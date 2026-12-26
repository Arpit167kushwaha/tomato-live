import { AppConfig } from '../../config';
import { DbAdapter } from '../../infra/db';
import { LocationStore } from '../../infra/geo/locationStore';
import { LatLng } from '../../types/domain';
import { round2 } from '../../utils/geo';

export interface SurgeSnapshot {
  zone_center: LatLng;
  radius_km: number;
  demand_orders: number;
  online_riders: number;
  available_capacity: number;
  demand_supply_ratio: number;
  surge_multiplier: number;
  is_surge_active: boolean;
}

/**
 * Bonus: Surge-aware zone calculator.
 * Computes live demand (unassigned ACCEPTED/READY orders) vs free rider capacity
 * in a zone around `location` to drive dynamic dispatch scoring & ETA congestion.
 */
export class SurgeService {
  constructor(
    private readonly db: DbAdapter,
    private readonly locationStore: LocationStore,
    private readonly config: AppConfig
  ) {}

  async computeZoneSurge(location: LatLng, radiusKm = 5): Promise<SurgeSnapshot> {
    if (!this.config.enableSurge) {
      return {
        zone_center: location,
        radius_km: radiusKm,
        demand_orders: 0,
        online_riders: 0,
        available_capacity: 0,
        demand_supply_ratio: 0,
        surge_multiplier: 1.0,
        is_surge_active: false,
      };
    }

    const maxAgeMs = this.config.riderOfflineSeconds * 1000;
    const nearbyRiders = await this.locationStore.findNearby(
      location.lat,
      location.lng,
      radiusKm,
      maxAgeMs
    );

    let availableCapacity = 0;
    if (nearbyRiders.length > 0) {
      const ids = nearbyRiders.map((r) => r.rider_id);
      const placeholders = ids.map((_, idx) => `$${idx + 1}`).join(',');
      const capRes = await this.db.query<{ capacity: number; active_load: number }>(
        `SELECT capacity, active_load FROM riders WHERE id IN (${placeholders})`,
        ids
      );
      for (const row of capRes.rows) {
        availableCapacity += Math.max(0, Number(row.capacity) - Number(row.active_load));
      }
    }

    // Bounding-box approximation for fast zone demand count.
    const latDelta = radiusKm / 111.0;
    const cosLat = Math.max(0.1, Math.cos((location.lat * Math.PI) / 180));
    const lngDelta = radiusKm / (111.0 * cosLat);

    const demandRes = await this.db.query<{ count: string | number }>(
      `SELECT COUNT(*) AS count FROM orders
       WHERE status IN ('READY', 'ACCEPTED')
         AND rider_id IS NULL
         AND pickup_lat BETWEEN $1 AND $2
         AND pickup_lng BETWEEN $3 AND $4`,
      [
        location.lat - latDelta,
        location.lat + latDelta,
        location.lng - lngDelta,
        location.lng + lngDelta,
      ]
    );

    const demandOrders = Number(demandRes.rows[0]?.count ?? 0);
    const ratio = demandOrders / Math.max(1, availableCapacity);

    let multiplier = 1.0;
    if (ratio >= 3.0) multiplier = 2.0;
    else if (ratio >= 2.0) multiplier = 1.75;
    else if (ratio >= 1.5) multiplier = 1.5;
    else if (ratio >= 1.0) multiplier = 1.25;

    return {
      zone_center: location,
      radius_km: radiusKm,
      demand_orders: demandOrders,
      online_riders: nearbyRiders.length,
      available_capacity: availableCapacity,
      demand_supply_ratio: round2(ratio),
      surge_multiplier: multiplier,
      is_surge_active: multiplier > 1.0,
    };
  }

  async getSurgeMultiplier(location: LatLng): Promise<number> {
    const snap = await this.computeZoneSurge(location);
    return snap.surge_multiplier;
  }
}
