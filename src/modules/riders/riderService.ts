import { AppConfig } from '../../config';
import { AppError } from '../../errors/AppError';
import { DbAdapter } from '../../infra/db';
import { LocationStore } from '../../infra/geo/locationStore';
import { EventBus } from '../../infra/pubsub/eventBus';
import { LocationSnapshot, OrderStatus, RiderRecord } from '../../types/domain';
import { calculateEta } from '../../utils/geo';

interface RawRiderRow {
  id: string;
  name: string;
  capacity: number;
  active_load: number;
  is_online: boolean | number;
  lat: number | null;
  lng: number | null;
  heading: number | null;
  speed_mps: number | null;
  last_seen_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

function toIso(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function mapRiderRow(row: RawRiderRow): RiderRecord {
  return {
    id: row.id,
    name: row.name,
    capacity: Number(row.capacity),
    active_load: Number(row.active_load),
    is_online: Boolean(row.is_online),
    lat: row.lat !== null && row.lat !== undefined ? Number(row.lat) : null,
    lng: row.lng !== null && row.lng !== undefined ? Number(row.lng) : null,
    heading: row.heading !== null && row.heading !== undefined ? Number(row.heading) : null,
    speed_mps: row.speed_mps !== null && row.speed_mps !== undefined ? Number(row.speed_mps) : null,
    last_seen_at: toIso(row.last_seen_at),
    created_at: toIso(row.created_at) ?? new Date().toISOString(),
    updated_at: toIso(row.updated_at) ?? new Date().toISOString(),
  };
}

export class RiderService {
  /**
   * Buffered dirty snapshots for write-behind DB flushing:
   * Every 5s ping updates Redis/memory GEO immediately (hot path), while Postgres/SQLite
   * receives batched snapshots every LOCATION_DB_FLUSH_INTERVAL_MS to keep DB write load low.
   */
  private readonly dirtySnapshots = new Map<string, LocationSnapshot>();
  private flushTimer: NodeJS.Timeout | null = null;
  private offlineTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: DbAdapter,
    private readonly locationStore: LocationStore,
    private readonly eventBus: EventBus,
    private readonly config: AppConfig
  ) {}

  startBackgroundJobs(): void {
    if (!this.flushTimer) {
      this.flushTimer = setInterval(() => {
        void this.flushLocationsToDb().catch((err) => {
          console.error('[riderService] flushLocationsToDb error:', err.message);
        });
      }, this.config.locationDbFlushIntervalMs);
      this.flushTimer.unref();
    }

    if (!this.offlineTimer) {
      this.offlineTimer = setInterval(() => {
        void this.sweepOfflineRiders().catch((err) => {
          console.error('[riderService] sweepOfflineRiders error:', err.message);
        });
      }, 5000);
      this.offlineTimer.unref();
    }
  }

  stopBackgroundJobs(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.offlineTimer) {
      clearInterval(this.offlineTimer);
      this.offlineTimer = null;
    }
  }

  async getRider(riderId: string): Promise<RiderRecord | null> {
    const res = await this.db.query<RawRiderRow>(`SELECT * FROM riders WHERE id = $1`, [riderId]);
    if (res.rowCount === 0) return null;
    const rider = mapRiderRow(res.rows[0]);
    const live = await this.locationStore.getLocation(riderId);
    const maxAgeMs = this.config.riderOfflineSeconds * 1000;
    if (live) {
      const isFresh = Date.now() - live.timestamp_ms <= maxAgeMs;
      return {
        ...rider,
        is_online: isFresh,
        lat: live.lat,
        lng: live.lng,
        heading: live.heading,
        speed_mps: live.speed_mps,
        last_seen_at: new Date(live.timestamp_ms).toISOString(),
      };
    }
    return rider;
  }

  async updateLocation(params: {
    riderId: string;
    lat: number;
    lng: number;
    heading?: number;
    speed_mps?: number;
    timestampMs?: number;
  }) {
    const { riderId, lat, lng, heading, speed_mps } = params;
    const existsRes = await this.db.query<{ id: string; is_online: boolean | number }>(
      `SELECT id, is_online FROM riders WHERE id = $1`,
      [riderId]
    );
    if (existsRes.rowCount === 0) {
      throw new AppError(404, 'NOT_FOUND', `Rider '${riderId}' not found`);
    }

    const nowMs = params.timestampMs ?? Date.now();
    const snapshot: LocationSnapshot = {
      rider_id: riderId,
      lat,
      lng,
      heading: heading ?? null,
      speed_mps: speed_mps ?? null,
      timestamp_ms: nowMs,
    };

    // 1. Hot-path write to Redis GEO / spatial grid with 60s heartbeat tracking.
    await this.locationStore.setLocation(snapshot, this.config.riderOfflineSeconds);

    // 2. Buffer durable DB write (write-behind flush every N seconds).
    this.dirtySnapshots.set(riderId, snapshot);

    // If rider was previously offline, flip is_online immediately so ops & DB queries stay accurate.
    if (!existsRes.rows[0].is_online) {
      await this.db.query(
        `UPDATE riders SET is_online = $1, lat = $2, lng = $3, last_seen_at = $4, updated_at = $4 WHERE id = $5`,
        [true, lat, lng, new Date(nowMs).toISOString(), riderId]
      );
    }

    // 3. Fan-out live location + recalculated ETA to every active order assigned to this rider (supports batching!).
    const activeOrdersRes = await this.db.query<{
      id: string;
      status: OrderStatus;
      pickup_lat: number;
      pickup_lng: number;
      dropoff_lat: number;
      dropoff_lng: number;
      surge_multiplier: number;
    }>(
      `SELECT id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, surge_multiplier
       FROM orders
       WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
      [riderId]
    );

    const isoNow = new Date(nowMs).toISOString();
    const updatedOrderIds: string[] = [];

    for (const order of activeOrdersRes.rows) {
      const eta = calculateEta({
        status: order.status,
        pickup: { lat: Number(order.pickup_lat), lng: Number(order.pickup_lng) },
        dropoff: { lat: Number(order.dropoff_lat), lng: Number(order.dropoff_lng) },
        riderLocation: { lat, lng },
        riderSpeedMps: speed_mps ?? null,
        surgeMultiplier: Number(order.surge_multiplier),
      });

      updatedOrderIds.push(order.id);
      await this.eventBus.publish(order.id, {
        type: 'rider.location',
        order_id: order.id,
        timestamp: isoNow,
        data: {
          rider_id: riderId,
          lat,
          lng,
          heading: snapshot.heading,
          speed_mps: snapshot.speed_mps,
          eta_seconds: eta.eta_seconds,
          eta_minutes: eta.eta_minutes,
          distance_km: eta.distance_km,
          eta_phase: eta.phase,
        },
      });
    }

    return {
      rider_id: riderId,
      lat,
      lng,
      heading: snapshot.heading,
      speed_mps: snapshot.speed_mps,
      is_online: Date.now() - nowMs <= this.config.riderOfflineSeconds * 1000,
      last_seen_at: isoNow,
      notified_orders: updatedOrderIds,
    };
  }

  async flushLocationsToDb(): Promise<number> {
    if (this.dirtySnapshots.size === 0) return 0;
    const batch = Array.from(this.dirtySnapshots.values());
    this.dirtySnapshots.clear();

    const nowIso = new Date().toISOString();
    const maxAgeMs = this.config.riderOfflineSeconds * 1000;

    await this.db.withTransaction(async (tx) => {
      for (const snap of batch) {
        const isOnline = Date.now() - snap.timestamp_ms <= maxAgeMs;
        await tx.query(
          `UPDATE riders
           SET lat = $1, lng = $2, heading = $3, speed_mps = $4,
               is_online = $5, last_seen_at = $6, updated_at = $7
           WHERE id = $8`,
          [
            snap.lat,
            snap.lng,
            snap.heading,
            snap.speed_mps,
            isOnline,
            new Date(snap.timestamp_ms).toISOString(),
            nowIso,
            snap.rider_id,
          ]
        );
      }
    });

    return batch.length;
  }

  /**
   * Removes riders silent for > RIDER_OFFLINE_SECONDS (default 60s) from active GEO index
   * and marks them offline in the durable database.
   */
  async sweepOfflineRiders(): Promise<string[]> {
    const maxAgeMs = this.config.riderOfflineSeconds * 1000;
    const staleIds = await this.locationStore.removeOfflineRiders(maxAgeMs);

    const cutoffIso = new Date(Date.now() - maxAgeMs).toISOString();
    const dbStale = await this.db.query<{ id: string }>(
      `SELECT id FROM riders WHERE is_online = $1 AND last_seen_at IS NOT NULL AND last_seen_at < $2`,
      [true, cutoffIso]
    );

    const allOffline = Array.from(new Set([...staleIds, ...dbStale.rows.map((r) => r.id)]));
    if (allOffline.length > 0) {
      const nowIso = new Date().toISOString();
      const placeholders = allOffline.map((_, i) => `$${i + 3}`).join(',');
      await this.db.query(
        `UPDATE riders SET is_online = $1, updated_at = $2 WHERE id IN (${placeholders})`,
        [false, nowIso, ...allOffline]
      );
    }

    return allOffline;
  }

  async findNearbyRiders(lat: number, lng: number, radiusKm: number) {
    const maxAgeMs = this.config.riderOfflineSeconds * 1000;
    const nearby = await this.locationStore.findNearby(lat, lng, radiusKm, maxAgeMs);
    if (nearby.length === 0) return [];

    const ids = nearby.map((n) => n.rider_id);
    const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');
    const metaRes = await this.db.query<{
      id: string;
      name: string;
      capacity: number;
      active_load: number;
    }>(`SELECT id, name, capacity, active_load FROM riders WHERE id IN (${placeholders})`, ids);

    const metaMap = new Map(metaRes.rows.map((r) => [r.id, r]));
    return nearby
      .map((n) => {
        const meta = metaMap.get(n.rider_id);
        if (!meta) return null;
        return {
          ...n,
          name: meta.name,
          capacity: Number(meta.capacity),
          active_load: Number(meta.active_load),
          available_slots: Math.max(0, Number(meta.capacity) - Number(meta.active_load)),
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);
  }
}
