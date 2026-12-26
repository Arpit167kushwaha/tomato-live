import Redis from 'ioredis';
import { LocationSnapshot } from '../../types/domain';
import { haversineDistanceKm, round2 } from '../../utils/geo';

export interface NearbyRider {
  rider_id: string;
  lat: number;
  lng: number;
  distance_km: number;
  heading: number | null;
  speed_mps: number | null;
  timestamp_ms: number;
}

export interface LocationStore {
  readonly mode: 'redis' | 'memory';
  setLocation(snapshot: LocationSnapshot, ttlSeconds: number): Promise<void>;
  getLocation(riderId: string): Promise<LocationSnapshot | null>;
  findNearby(lat: number, lng: number, radiusKm: number, maxAgeMs: number): Promise<NearbyRider[]>;
  getOnlineRiderIds(maxAgeMs: number): Promise<string[]>;
  removeOfflineRiders(maxAgeMs: number): Promise<string[]>;
  markOffline(riderId: string): Promise<void>;
  close(): Promise<void>;
}

const GEO_KEY = 'tomato:riders:geo';
const HEARTBEAT_ZSET = 'tomato:riders:heartbeats';
const META_PREFIX = 'tomato:riders:meta:';

export class RedisLocationStore implements LocationStore {
  public readonly mode = 'redis' as const;

  constructor(private readonly redis: Redis) {}

  async setLocation(snapshot: LocationSnapshot, ttlSeconds: number): Promise<void> {
    const metaKey = `${META_PREFIX}${snapshot.rider_id}`;
    const pipeline = this.redis.pipeline();
    pipeline.geoadd(GEO_KEY, snapshot.lng, snapshot.lat, snapshot.rider_id);
    pipeline.zadd(HEARTBEAT_ZSET, snapshot.timestamp_ms, snapshot.rider_id);
    pipeline.hset(metaKey, {
      lat: String(snapshot.lat),
      lng: String(snapshot.lng),
      heading: snapshot.heading !== null ? String(snapshot.heading) : '',
      speed_mps: snapshot.speed_mps !== null ? String(snapshot.speed_mps) : '',
      timestamp_ms: String(snapshot.timestamp_ms),
    });
    // Slightly longer than offline threshold so ops/debugging can read last known ping before pruning.
    pipeline.expire(metaKey, ttlSeconds * 2);
    await pipeline.exec();
  }

  async getLocation(riderId: string): Promise<LocationSnapshot | null> {
    const data = await this.redis.hgetall(`${META_PREFIX}${riderId}`);
    if (!data || !data.lat || !data.lng) return null;
    return {
      rider_id: riderId,
      lat: Number.parseFloat(data.lat),
      lng: Number.parseFloat(data.lng),
      heading: data.heading ? Number.parseFloat(data.heading) : null,
      speed_mps: data.speed_mps ? Number.parseFloat(data.speed_mps) : null,
      timestamp_ms: Number.parseInt(data.timestamp_ms || '0', 10),
    };
  }

  async findNearby(
    lat: number,
    lng: number,
    radiusKm: number,
    maxAgeMs: number
  ): Promise<NearbyRider[]> {
    // GEOSEARCH returns [member, distance, [lng, lat]] when WITHDIST WITHCOORD are requested.
    const raw = (await this.redis.call(
      'GEOSEARCH',
      GEO_KEY,
      'FROMLONLAT',
      String(lng),
      String(lat),
      'BYRADIUS',
      String(radiusKm),
      'km',
      'ASC',
      'WITHDIST',
      'WITHCOORD'
    )) as Array<[string, string, [string, string]]>;

    if (!Array.isArray(raw) || raw.length === 0) return [];

    const cutoffMs = Date.now() - maxAgeMs;
    const pipeline = this.redis.pipeline();
    for (const [riderId] of raw) {
      pipeline.hgetall(`${META_PREFIX}${riderId}`);
    }
    const metaResults = await pipeline.exec();

    const results: NearbyRider[] = [];
    for (let i = 0; i < raw.length; i++) {
      const [riderId, distStr, coords] = raw[i];
      const metaTuple = metaResults?.[i];
      const meta = (metaTuple && !metaTuple[0] ? metaTuple[1] : null) as
        | Record<string, string>
        | null;
      const timestampMs = meta?.timestamp_ms ? Number.parseInt(meta.timestamp_ms, 10) : 0;

      // Double-check heartbeat freshness even before the background sweeper removes the rider.
      if (timestampMs < cutoffMs) continue;

      results.push({
        rider_id: riderId,
        lat: Number.parseFloat(coords[1]),
        lng: Number.parseFloat(coords[0]),
        distance_km: round2(Number.parseFloat(distStr)),
        heading: meta?.heading ? Number.parseFloat(meta.heading) : null,
        speed_mps: meta?.speed_mps ? Number.parseFloat(meta.speed_mps) : null,
        timestamp_ms: timestampMs,
      });
    }
    return results;
  }

  async getOnlineRiderIds(maxAgeMs: number): Promise<string[]> {
    const cutoffMs = Date.now() - maxAgeMs;
    return this.redis.zrangebyscore(HEARTBEAT_ZSET, cutoffMs, '+inf');
  }

  async removeOfflineRiders(maxAgeMs: number): Promise<string[]> {
    const cutoffMs = Date.now() - maxAgeMs;
    const staleIds = await this.redis.zrangebyscore(HEARTBEAT_ZSET, '-inf', cutoffMs - 1);
    if (staleIds.length === 0) return [];

    const pipeline = this.redis.pipeline();
    pipeline.zrem(HEARTBEAT_ZSET, ...staleIds);
    pipeline.zrem(GEO_KEY, ...staleIds);
    await pipeline.exec();
    return staleIds;
  }

  async markOffline(riderId: string): Promise<void> {
    const pipeline = this.redis.pipeline();
    pipeline.zrem(HEARTBEAT_ZSET, riderId);
    pipeline.zrem(GEO_KEY, riderId);
    await pipeline.exec();
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}

/**
 * In-memory spatial-grid GEO store mirroring Redis GEO + heartbeat sorted-set semantics.
 * Buckets riders into ~1.1km grid cells (0.01 deg) for fast nearby lookups without scanning all riders.
 */
export class InMemoryLocationStore implements LocationStore {
  public readonly mode = 'memory' as const;
  private readonly locations = new Map<string, LocationSnapshot>();
  private readonly riderCell = new Map<string, string>();
  private readonly grid = new Map<string, Set<string>>();
  private readonly cellSize = 0.01; // ~1.11 km per latitude cell

  private cellKey(lat: number, lng: number): string {
    return `${Math.floor(lat / this.cellSize)}:${Math.floor(lng / this.cellSize)}`;
  }

  async setLocation(snapshot: LocationSnapshot, _ttlSeconds: number): Promise<void> {
    const nextCell = this.cellKey(snapshot.lat, snapshot.lng);
    const prevCell = this.riderCell.get(snapshot.rider_id);
    if (prevCell && prevCell !== nextCell) {
      const bucket = this.grid.get(prevCell);
      if (bucket) {
        bucket.delete(snapshot.rider_id);
        if (bucket.size === 0) this.grid.delete(prevCell);
      }
    }
    let bucket = this.grid.get(nextCell);
    if (!bucket) {
      bucket = new Set<string>();
      this.grid.set(nextCell, bucket);
    }
    bucket.add(snapshot.rider_id);
    this.riderCell.set(snapshot.rider_id, nextCell);
    this.locations.set(snapshot.rider_id, snapshot);
  }

  async getLocation(riderId: string): Promise<LocationSnapshot | null> {
    return this.locations.get(riderId) ?? null;
  }

  async findNearby(
    lat: number,
    lng: number,
    radiusKm: number,
    maxAgeMs: number
  ): Promise<NearbyRider[]> {
    const cutoffMs = Date.now() - maxAgeMs;
    const latDelta = radiusKm / 111.0;
    const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
    const lngDelta = radiusKm / (111.0 * cosLat);

    const minRow = Math.floor((lat - latDelta) / this.cellSize);
    const maxRow = Math.floor((lat + latDelta) / this.cellSize);
    const minCol = Math.floor((lng - lngDelta) / this.cellSize);
    const maxCol = Math.floor((lng + lngDelta) / this.cellSize);

    const results: NearbyRider[] = [];
    for (let r = minRow; r <= maxRow; r++) {
      for (let c = minCol; c <= maxCol; c++) {
        const bucket = this.grid.get(`${r}:${c}`);
        if (!bucket) continue;
        for (const riderId of bucket) {
          const snap = this.locations.get(riderId);
          if (!snap || snap.timestamp_ms < cutoffMs) continue;
          const dist = haversineDistanceKm({ lat, lng }, { lat: snap.lat, lng: snap.lng });
          if (dist <= radiusKm) {
            results.push({
              rider_id: riderId,
              lat: snap.lat,
              lng: snap.lng,
              distance_km: round2(dist),
              heading: snap.heading,
              speed_mps: snap.speed_mps,
              timestamp_ms: snap.timestamp_ms,
            });
          }
        }
      }
    }

    results.sort((a, b) => a.distance_km - b.distance_km);
    return results;
  }

  async getOnlineRiderIds(maxAgeMs: number): Promise<string[]> {
    const cutoffMs = Date.now() - maxAgeMs;
    const ids: string[] = [];
    for (const [id, snap] of this.locations.entries()) {
      if (snap.timestamp_ms >= cutoffMs) ids.push(id);
    }
    return ids;
  }

  async removeOfflineRiders(maxAgeMs: number): Promise<string[]> {
    const cutoffMs = Date.now() - maxAgeMs;
    const removed: string[] = [];
    for (const [id, snap] of this.locations.entries()) {
      if (snap.timestamp_ms < cutoffMs) {
        await this.markOffline(id);
        removed.push(id);
      }
    }
    return removed;
  }

  async markOffline(riderId: string): Promise<void> {
    const cell = this.riderCell.get(riderId);
    if (cell) {
      const bucket = this.grid.get(cell);
      if (bucket) {
        bucket.delete(riderId);
        if (bucket.size === 0) this.grid.delete(cell);
      }
      this.riderCell.delete(riderId);
    }
    this.locations.delete(riderId);
  }

  async close(): Promise<void> {
    // Nothing to close.
  }
}
