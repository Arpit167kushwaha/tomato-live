import { AppConfig } from '../../config';
import { AppError } from '../../errors/AppError';
import { DbAdapter, isUniqueConstraintError } from '../../infra/db';
import { LocationStore } from '../../infra/geo/locationStore';
import { EventBus } from '../../infra/pubsub/eventBus';
import { DispatchJob, DispatchQueue } from '../../infra/queue/dispatchQueue';
import { DispatchOfferRecord, OfferStatus, OrderStatus } from '../../types/domain';
import { generateId } from '../../utils/crypto';
import { areOrdersBatchCompatible, calculateEta, round2 } from '../../utils/geo';
import { SurgeService } from './surgeService';

interface RawOfferRow {
  id: string;
  order_id: string;
  rider_id: string;
  batch_with_order_id: string | null;
  status: OfferStatus;
  distance_km: number;
  score: number;
  attempt: number;
  expires_at: string | Date;
  responded_at: string | Date | null;
  created_at: string | Date;
}

function toIso(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function mapOfferRow(row: RawOfferRow): DispatchOfferRecord {
  return {
    id: row.id,
    order_id: row.order_id,
    rider_id: row.rider_id,
    batch_with_order_id: row.batch_with_order_id,
    status: row.status,
    distance_km: Number(row.distance_km),
    score: Number(row.score),
    attempt: Number(row.attempt),
    expires_at: toIso(row.expires_at) ?? new Date().toISOString(),
    responded_at: toIso(row.responded_at),
    created_at: toIso(row.created_at) ?? new Date().toISOString(),
  };
}

export class DispatchWorker {
  private pollTimer: NodeJS.Timeout | null = null;
  private isPolling = false;
  private lastRecoveryCheckMs = 0;

  // Lightweight live metrics for /api/ops/metrics
  private totalDispatchLatencyMs = 0;
  private dispatchAssignedCount = 0;
  private totalOffersCreated = 0;
  private totalOffersExpired = 0;
  private totalBatchedAssignments = 0;

  constructor(
    private readonly db: DbAdapter,
    private readonly locationStore: LocationStore,
    private readonly dispatchQueue: DispatchQueue,
    private readonly eventBus: EventBus,
    private readonly surgeService: SurgeService,
    private readonly config: AppConfig
  ) {}

  start(): void {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      void this.tick();
    }, this.config.dispatchPollIntervalMs);
    this.pollTimer.unref();
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  getMetrics() {
    return {
      total_offers_created: this.totalOffersCreated,
      total_offers_expired: this.totalOffersExpired,
      total_assignments: this.dispatchAssignedCount,
      total_batched_assignments: this.totalBatchedAssignments,
      avg_dispatch_latency_ms:
        this.dispatchAssignedCount > 0
          ? Math.round(this.totalDispatchLatencyMs / this.dispatchAssignedCount)
          : 0,
    };
  }

  private async tick(): Promise<void> {
    if (this.isPolling) return;
    this.isPolling = true;
    try {
      const jobs = await this.dispatchQueue.claimDue(25);
      for (const job of jobs) {
        try {
          await this.processJob(job);
        } catch (err) {
          console.error(`[dispatchWorker] job ${job.id} (${job.type}) failed:`, err);
        }
      }

      // Safety net every 5s: recover any READY unassigned order with no active PENDING offer
      // (protects against process crashes between DB commit and queue enqueue).
      if (Date.now() - this.lastRecoveryCheckMs >= 5000) {
        this.lastRecoveryCheckMs = Date.now();
        await this.recoverStuckOrders();
      }
    } finally {
      this.isPolling = false;
    }
  }

  private async processJob(job: DispatchJob): Promise<void> {
    if (job.type === 'DISPATCH_ORDER') {
      await this.dispatchOrder(job.orderId, job.attempt, job.excludedRiderIds);
    } else if (job.type === 'OFFER_TIMEOUT') {
      await this.handleOfferTimeout(job);
    }
  }

  private async recoverStuckOrders(): Promise<void> {
    const nowIso = new Date().toISOString();

    // First expire any overdue PENDING offers that survived a restart.
    const overdueOffers = await this.db.query<RawOfferRow>(
      `SELECT * FROM dispatch_offers WHERE status = 'PENDING' AND expires_at <= $1 LIMIT 50`,
      [nowIso]
    );
    for (const row of overdueOffers.rows) {
      const offer = mapOfferRow(row);
      await this.handleOfferTimeout({
        id: 'recovery',
        type: 'OFFER_TIMEOUT',
        offerId: offer.id,
        orderId: offer.order_id,
        riderId: offer.rider_id,
        attempt: offer.attempt,
        excludedRiderIds: [],
      });
    }

    // Re-enqueue READY unassigned orders without a PENDING offer.
    const stuckRes = await this.db.query<{ id: string }>(
      `SELECT o.id FROM orders o
       WHERE o.status = 'READY'
         AND o.rider_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM dispatch_offers dof
           WHERE dof.order_id = o.id AND dof.status = 'PENDING'
         )
       LIMIT 25`
    );
    for (const row of stuckRes.rows) {
      await this.dispatchQueue.enqueue({
        type: 'DISPATCH_ORDER',
        orderId: row.id,
        attempt: 1,
        excludedRiderIds: [],
      });
    }
  }

  async dispatchOrder(
    orderId: string,
    attempt: number,
    excludedRiderIds: string[]
  ): Promise<DispatchOfferRecord | null> {
    const orderRes = await this.db.query<{
      id: string;
      status: OrderStatus;
      rider_id: string | null;
      pickup_lat: number;
      pickup_lng: number;
      dropoff_lat: number;
      dropoff_lng: number;
      surge_multiplier: number;
    }>(
      `SELECT id, status, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, surge_multiplier
       FROM orders WHERE id = $1`,
      [orderId]
    );

    const order = orderRes.rows[0];
    if (!order || order.status !== 'READY' || order.rider_id !== null) {
      return null;
    }

    // Skip if an active PENDING offer already exists for this order.
    const nowIso = new Date().toISOString();
    const activeOffer = await this.db.query<{ id: string }>(
      `SELECT id FROM dispatch_offers
       WHERE order_id = $1 AND status = 'PENDING' AND expires_at > $2`,
      [orderId, nowIso]
    );
    if (activeOffer.rowCount > 0) {
      return null;
    }

    const pickup = { lat: Number(order.pickup_lat), lng: Number(order.pickup_lng) };
    const dropoff = { lat: Number(order.dropoff_lat), lng: Number(order.dropoff_lng) };
    const surge = await this.surgeService.computeZoneSurge(pickup, this.config.dispatchBaseRadiusKm);

    // Expanding radius search (faster expansion when zone is in surge).
    const radii = surge.is_surge_active
      ? [
          this.config.dispatchBaseRadiusKm * 1.5,
          this.config.dispatchMaxRadiusKm,
        ]
      : [
          this.config.dispatchBaseRadiusKm,
          this.config.dispatchBaseRadiusKm * 2,
          this.config.dispatchMaxRadiusKm,
        ];

    const excludedSet = new Set(excludedRiderIds);
    const maxAgeMs = this.config.riderOfflineSeconds * 1000;

    let bestCandidate: {
      riderId: string;
      distanceKm: number;
      score: number;
      batchWithOrderId: string | null;
    } | null = null;

    for (const radiusKm of radii) {
      const nearby = await this.locationStore.findNearby(pickup.lat, pickup.lng, radiusKm, maxAgeMs);
      const filtered = nearby.filter((r) => !excludedSet.has(r.rider_id));
      if (filtered.length === 0) continue;

      const ids = filtered.map((r) => r.rider_id);
      const placeholders = ids.map((_, i) => `$${i + 1}`).join(',');

      // Load riders who still have capacity available.
      const ridersRes = await this.db.query<{
        id: string;
        capacity: number;
        active_load: number;
      }>(
        `SELECT id, capacity, active_load FROM riders
         WHERE id IN (${placeholders}) AND active_load < capacity`,
        ids
      );
      if (ridersRes.rowCount === 0) continue;
      const riderMap = new Map(ridersRes.rows.map((r) => [r.id, r]));

      // Avoid blasting a rider who already has another pending offer right now.
      const busyOffersRes = await this.db.query<{ rider_id: string }>(
        `SELECT DISTINCT rider_id FROM dispatch_offers
         WHERE status = 'PENDING' AND expires_at > $${ids.length + 1}
           AND rider_id IN (${placeholders})`,
        [...ids, nowIso]
      );
      const busyOfferSet = new Set(busyOffersRes.rows.map((r) => r.rider_id));

      // Preload active orders for potential batching (riders with active_load === 1).
      const batchCandidates = new Map<
        string,
        {
          id: string;
          pickup_lat: number;
          pickup_lng: number;
          dropoff_lat: number;
          dropoff_lng: number;
        }
      >();
      if (this.config.enableBatching) {
        const activeLoadIds = ridersRes.rows
          .filter((r) => Number(r.active_load) >= 1 && Number(r.active_load) < Number(r.capacity))
          .map((r) => r.id);
        if (activeLoadIds.length > 0) {
          const bPlaceholders = activeLoadIds.map((_, i) => `$${i + 1}`).join(',');
          const activeOrdersRes = await this.db.query<{
            id: string;
            rider_id: string;
            pickup_lat: number;
            pickup_lng: number;
            dropoff_lat: number;
            dropoff_lng: number;
          }>(
            `SELECT id, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
             FROM orders
             WHERE rider_id IN (${bPlaceholders}) AND status IN ('READY', 'PICKED_UP')`,
            activeLoadIds
          );
          for (const ao of activeOrdersRes.rows) {
            if (!batchCandidates.has(ao.rider_id)) {
              batchCandidates.set(ao.rider_id, ao);
            }
          }
        }
      }

      const scored: Array<{
        riderId: string;
        distanceKm: number;
        score: number;
        batchWithOrderId: string | null;
      }> = [];

      for (const n of filtered) {
        const rider = riderMap.get(n.rider_id);
        if (!rider) continue;
        if (busyOfferSet.has(n.rider_id)) continue;

        const activeLoad = Number(rider.active_load);
        const capacity = Number(rider.capacity);
        let batchWithOrderId: string | null = null;
        let score = n.distance_km; // Lower score = better match

        if (activeLoad > 0) {
          if (!this.config.enableBatching) continue;
          const existingOrder = batchCandidates.get(n.rider_id);
          if (!existingOrder) continue;

          const compat = areOrdersBatchCompatible({
            existingPickup: {
              lat: Number(existingOrder.pickup_lat),
              lng: Number(existingOrder.pickup_lng),
            },
            existingDropoff: {
              lat: Number(existingOrder.dropoff_lat),
              lng: Number(existingOrder.dropoff_lng),
            },
            candidatePickup: pickup,
            candidateDropoff: dropoff,
            maxPickupDistKm: this.config.batchMaxPickupDistKm,
            maxDropoffDistKm: this.config.batchMaxDropoffDistKm,
          });
          if (!compat.compatible) continue;

          batchWithOrderId = existingOrder.id;
          // Mild detour penalty normally; under surge, favor compatible batching to clear backlog!
          const detourWeight = surge.is_surge_active ? 0.35 : 0.75;
          score = n.distance_km + compat.detourKm * detourWeight;
        } else if (surge.is_surge_active && capacity >= 2) {
          // Under surge, slightly prefer idle multi-capacity riders who can later batch.
          score -= 0.25;
        }

        scored.push({
          riderId: n.rider_id,
          distanceKm: round2(n.distance_km),
          score: round2(score),
          batchWithOrderId,
        });
      }

      if (scored.length > 0) {
        scored.sort((a, b) => a.score - b.score);
        bestCandidate = scored[0];
        break;
      }
    }

    if (!bestCandidate) {
      // No available rider right now: retry with short backoff (capped) so orders eventually assign.
      if (attempt < 20) {
        const retryDelayMs = Math.min(10000, 1500 * Math.min(attempt, 6));
        await this.dispatchQueue.enqueue(
          {
            type: 'DISPATCH_ORDER',
            orderId,
            attempt: attempt + 1,
            // After exhausting all riders, allow retrying earlier riders on next wave.
            excludedRiderIds: attempt % 5 === 0 ? [] : excludedRiderIds,
          },
          retryDelayMs
        );
      }
      return null;
    }

    // Create offer inside transaction. Partial unique index guarantees at most 1 PENDING offer per order.
    const offerId = generateId('off');
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + this.config.offerTtlSeconds * 1000);

    try {
      const created = await this.db.withTransaction(async (tx) => {
        const lockedOrder = await tx.query<{ status: OrderStatus; rider_id: string | null }>(
          `SELECT status, rider_id FROM orders WHERE id = $1${tx.forUpdate()}`,
          [orderId]
        );
        if (
          lockedOrder.rowCount === 0 ||
          lockedOrder.rows[0].status !== 'READY' ||
          lockedOrder.rows[0].rider_id !== null
        ) {
          return null;
        }

        await tx.query(
          `INSERT INTO dispatch_offers (
            id, order_id, rider_id, batch_with_order_id, status,
            distance_km, score, attempt, expires_at, created_at
          ) VALUES ($1, $2, $3, $4, 'PENDING', $5, $6, $7, $8, $9)`,
          [
            offerId,
            orderId,
            bestCandidate!.riderId,
            bestCandidate!.batchWithOrderId,
            bestCandidate!.distanceKm,
            bestCandidate!.score,
            attempt,
            expiresAt.toISOString(),
            createdAt.toISOString(),
          ]
        );

        // Keep latest surge multiplier visible on order record if updated.
        if (this.config.enableSurge && surge.surge_multiplier !== Number(order.surge_multiplier)) {
          await tx.query(`UPDATE orders SET surge_multiplier = $1, updated_at = $2 WHERE id = $3`, [
            surge.surge_multiplier,
            createdAt.toISOString(),
            orderId,
          ]);
        }

        return {
          id: offerId,
          order_id: orderId,
          rider_id: bestCandidate!.riderId,
          batch_with_order_id: bestCandidate!.batchWithOrderId,
          status: 'PENDING' as OfferStatus,
          distance_km: bestCandidate!.distanceKm,
          score: bestCandidate!.score,
          attempt,
          expires_at: expiresAt.toISOString(),
          responded_at: null,
          created_at: createdAt.toISOString(),
        };
      });

      if (!created) return null;

      this.totalOffersCreated += 1;

      // Schedule delayed timeout check (30s default) so unanswered offers cascade to the next rider.
      await this.dispatchQueue.enqueue(
        {
          type: 'OFFER_TIMEOUT',
          offerId: created.id,
          orderId: created.order_id,
          riderId: created.rider_id,
          attempt,
          excludedRiderIds: [...excludedRiderIds, created.rider_id],
        },
        this.config.offerTtlSeconds * 1000
      );

      await this.eventBus.publish(orderId, {
        type: 'offer.created',
        order_id: orderId,
        timestamp: created.created_at,
        data: {
          offer_id: created.id,
          rider_id: created.rider_id,
          distance_km: created.distance_km,
          batch_with_order_id: created.batch_with_order_id,
          expires_at: created.expires_at,
          surge_multiplier: surge.surge_multiplier,
        },
      });

      return created;
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        // Another concurrent worker already created a PENDING offer for this order. Safe no-op.
        return null;
      }
      throw err;
    }
  }

  private async handleOfferTimeout(job: Extract<DispatchJob, { type: 'OFFER_TIMEOUT' }>): Promise<void> {
    const nowIso = new Date().toISOString();
    const expired = await this.db.withTransaction(async (tx) => {
      const upd = await tx.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = $1
         WHERE id = $2 AND status = 'PENDING' AND expires_at <= $3`,
        [nowIso, job.offerId, nowIso]
      );
      return upd.rowCount > 0;
    });

    if (!expired) {
      // Offer was already accepted, rejected, or order was cancelled.
      return;
    }

    this.totalOffersExpired += 1;

    await this.dispatchQueue.enqueue({
      type: 'DISPATCH_ORDER',
      orderId: job.orderId,
      attempt: job.attempt + 1,
      excludedRiderIds: Array.from(new Set([...job.excludedRiderIds, job.riderId])),
    });
  }

  async getActiveOffersForRider(riderId: string) {
    const nowIso = new Date().toISOString();

    // Lazily expire any stale pending offers belonging to this rider first.
    await this.db.query(
      `UPDATE dispatch_offers
       SET status = 'EXPIRED', responded_at = $1
       WHERE rider_id = $2 AND status = 'PENDING' AND expires_at <= $1`,
      [nowIso, riderId]
    );

    const res = await this.db.query<
      RawOfferRow & {
        pickup_lat: number;
        pickup_lng: number;
        dropoff_lat: number;
        dropoff_lng: number;
        total: number;
      }
    >(
      `SELECT dof.*, o.pickup_lat, o.pickup_lng, o.dropoff_lat, o.dropoff_lng, o.total
       FROM dispatch_offers dof
       JOIN orders o ON o.id = dof.order_id
       WHERE dof.rider_id = $1
         AND dof.status = 'PENDING'
         AND dof.expires_at > $2
         AND o.rider_id IS NULL
         AND o.status = 'READY'
       ORDER BY dof.created_at DESC`,
      [riderId, nowIso]
    );

    return res.rows.map((row) => ({
      offer_id: row.id,
      order_id: row.order_id,
      status: row.status,
      distance_km: Number(row.distance_km),
      batch_with_order_id: row.batch_with_order_id,
      pickup: { lat: Number(row.pickup_lat), lng: Number(row.pickup_lng) },
      dropoff: { lat: Number(row.dropoff_lat), lng: Number(row.dropoff_lng) },
      order_total: Number(row.total),
      expires_at: toIso(row.expires_at),
      created_at: toIso(row.created_at),
    }));
  }

  /**
   * CRITICAL CONCURRENCY PATH:
   * Guarantees under arbitrary parallel load:
   * 1. Zero double assignment (atomic UPDATE orders ... WHERE rider_id IS NULL AND status = 'READY')
   * 2. Never exceed rider capacity (atomic UPDATE riders ... WHERE active_load < capacity)
   * 3. Late accept after 30s timeout is cleanly rejected (409 OFFER_EXPIRED)
   * Consistent lock order: offer -> order -> rider (prevents deadlocks in Postgres).
   */
  async acceptOffer(params: { riderId: string; offerId: string }) {
    const { riderId, offerId } = params;
    const now = new Date();
    const nowIso = now.toISOString();

    const outcome = await this.db.withTransaction(async (tx) => {
      // 1. Lock offer row.
      const offerRes = await tx.query<RawOfferRow>(
        `SELECT * FROM dispatch_offers WHERE id = $1${tx.forUpdate()}`,
        [offerId]
      );
      if (offerRes.rowCount === 0) {
        throw new AppError(404, 'NOT_FOUND', `Offer '${offerId}' not found`);
      }
      const offer = mapOfferRow(offerRes.rows[0]);

      if (offer.rider_id !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'This offer was not assigned to you');
      }
      if (offer.status !== 'PENDING') {
        throw new AppError(
          409,
          offer.status === 'EXPIRED' ? 'OFFER_EXPIRED' : 'OFFER_NOT_PENDING',
          `Offer is no longer pending (status: ${offer.status})`,
          { status: offer.status }
        );
      }

      // Check strict timeout even if delayed timeout job has not executed yet!
      if (new Date(offer.expires_at).getTime() <= now.getTime()) {
        await tx.query(
          `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = $1 WHERE id = $2`,
          [nowIso, offerId]
        );
        return { expired: true as const, offer };
      }

      // 2. Lock order row.
      const orderRes = await tx.query<{
        id: string;
        status: OrderStatus;
        rider_id: string | null;
        pickup_lat: number;
        pickup_lng: number;
        dropoff_lat: number;
        dropoff_lng: number;
        surge_multiplier: number;
        ready_at: string | Date | null;
      }>(
        `SELECT id, status, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, surge_multiplier, ready_at
         FROM orders WHERE id = $1${tx.forUpdate()}`,
        [offer.order_id]
      );
      if (orderRes.rowCount === 0) {
        throw new AppError(404, 'NOT_FOUND', `Order '${offer.order_id}' not found`);
      }
      const order = orderRes.rows[0];

      if (order.rider_id !== null) {
        throw new AppError(
          409,
          'ORDER_ALREADY_ASSIGNED',
          'Order has already been assigned to another rider'
        );
      }
      if (order.status !== 'READY') {
        throw new AppError(
          409,
          'ORDER_NOT_READY',
          `Order is not ready for dispatch (status: ${order.status})`
        );
      }

      // 3. Lock rider row and enforce capacity atomically.
      const riderRes = await tx.query<{ id: string; capacity: number; active_load: number }>(
        `SELECT id, capacity, active_load FROM riders WHERE id = $1${tx.forUpdate()}`,
        [riderId]
      );
      if (riderRes.rowCount === 0) {
        throw new AppError(404, 'NOT_FOUND', `Rider '${riderId}' not found`);
      }
      const rider = riderRes.rows[0];
      if (Number(rider.active_load) >= Number(rider.capacity)) {
        throw new AppError(
          409,
          'RIDER_AT_CAPACITY',
          `Rider has reached maximum capacity (${rider.capacity})`,
          { active_load: Number(rider.active_load), capacity: Number(rider.capacity) }
        );
      }

      // Bonus: link shared batch_id if batched with rider's existing active order.
      let batchId: string | null = null;
      if (offer.batch_with_order_id) {
        const existingRes = await tx.query<{ batch_id: string | null; status: OrderStatus; rider_id: string | null }>(
          `SELECT batch_id, status, rider_id FROM orders WHERE id = $1`,
          [offer.batch_with_order_id]
        );
        const existingOrder = existingRes.rows[0];
        if (
          existingOrder &&
          existingOrder.rider_id === riderId &&
          (existingOrder.status === 'READY' || existingOrder.status === 'PICKED_UP')
        ) {
          batchId = existingOrder.batch_id ?? generateId('bat');
          if (!existingOrder.batch_id) {
            await tx.query(`UPDATE orders SET batch_id = $1 WHERE id = $2`, [
              batchId,
              offer.batch_with_order_id,
            ]);
          }
        }
      }

      // 4. Conditional atomic updates (belt-and-suspenders guard).
      const orderUpd = await tx.query(
        `UPDATE orders
         SET rider_id = $1, batch_id = $2, assigned_at = $3, updated_at = $3
         WHERE id = $4 AND rider_id IS NULL AND status = 'READY'`,
        [riderId, batchId, nowIso, offer.order_id]
      );
      if (orderUpd.rowCount === 0) {
        throw new AppError(
          409,
          'ORDER_ALREADY_ASSIGNED',
          'Order was assigned concurrently to another rider'
        );
      }

      const riderUpd = await tx.query(
        `UPDATE riders
         SET active_load = active_load + 1, updated_at = $1
         WHERE id = $2 AND active_load < capacity`,
        [nowIso, riderId]
      );
      if (riderUpd.rowCount === 0) {
        throw new AppError(409, 'RIDER_AT_CAPACITY', 'Rider is at full capacity');
      }

      await tx.query(
        `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = $1 WHERE id = $2`,
        [nowIso, offerId]
      );

      // Cancel any other pending offers for this order.
      await tx.query(
        `UPDATE dispatch_offers
         SET status = 'CANCELLED', responded_at = $1
         WHERE order_id = $2 AND id <> $3 AND status = 'PENDING'`,
        [nowIso, offer.order_id, offerId]
      );

      return {
        expired: false as const,
        offer,
        order,
        batchId,
        newActiveLoad: Number(rider.active_load) + 1,
        capacity: Number(rider.capacity),
      };
    });

    if (outcome.expired) {
      this.totalOffersExpired += 1;
      // Trigger immediate re-dispatch since the offer expired before acceptance.
      await this.dispatchQueue.enqueue({
        type: 'DISPATCH_ORDER',
        orderId: outcome.offer.order_id,
        attempt: outcome.offer.attempt + 1,
        excludedRiderIds: [riderId],
      });
      throw new AppError(
        409,
        'OFFER_EXPIRED',
        'Offer expired before acceptance and is being reassigned to another rider'
      );
    }

    // Track dispatch metrics.
    this.dispatchAssignedCount += 1;
    if (outcome.batchId) this.totalBatchedAssignments += 1;
    const readyIso = toIso(outcome.order.ready_at);
    if (readyIso) {
      const latency = Math.max(0, now.getTime() - new Date(readyIso).getTime());
      this.totalDispatchLatencyMs += latency;
    }

    const riderLoc = await this.locationStore.getLocation(riderId);
    const eta = calculateEta({
      status: 'READY',
      pickup: { lat: Number(outcome.order.pickup_lat), lng: Number(outcome.order.pickup_lng) },
      dropoff: { lat: Number(outcome.order.dropoff_lat), lng: Number(outcome.order.dropoff_lng) },
      riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
      riderSpeedMps: riderLoc?.speed_mps ?? null,
      surgeMultiplier: Number(outcome.order.surge_multiplier),
    });

    await this.eventBus.publish(outcome.offer.order_id, {
      type: 'rider.assigned',
      order_id: outcome.offer.order_id,
      timestamp: nowIso,
      data: {
        rider_id: riderId,
        offer_id: offerId,
        batch_id: outcome.batchId,
        rider_location: riderLoc
          ? { lat: riderLoc.lat, lng: riderLoc.lng, heading: riderLoc.heading }
          : null,
        eta_seconds: eta.eta_seconds,
        eta_minutes: eta.eta_minutes,
        eta_phase: eta.phase,
      },
    });

    if (outcome.batchId && outcome.offer.batch_with_order_id) {
      await this.eventBus.publish(outcome.offer.batch_with_order_id, {
        type: 'order.batched',
        order_id: outcome.offer.batch_with_order_id,
        timestamp: nowIso,
        data: {
          batch_id: outcome.batchId,
          batched_with_order_id: outcome.offer.order_id,
          rider_id: riderId,
        },
      });
    }

    return {
      offer_id: offerId,
      order_id: outcome.offer.order_id,
      rider_id: riderId,
      status: 'ACCEPTED',
      batch_id: outcome.batchId,
      active_load: outcome.newActiveLoad,
      capacity: outcome.capacity,
      eta_seconds: eta.eta_seconds,
      eta_minutes: eta.eta_minutes,
    };
  }

  async rejectOffer(params: { riderId: string; offerId: string }) {
    const { riderId, offerId } = params;
    const nowIso = new Date().toISOString();

    const offer = await this.db.withTransaction(async (tx) => {
      const res = await tx.query<RawOfferRow>(
        `SELECT * FROM dispatch_offers WHERE id = $1${tx.forUpdate()}`,
        [offerId]
      );
      if (res.rowCount === 0) {
        throw new AppError(404, 'NOT_FOUND', `Offer '${offerId}' not found`);
      }
      const row = mapOfferRow(res.rows[0]);
      if (row.rider_id !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'This offer does not belong to you');
      }
      if (row.status !== 'PENDING') {
        throw new AppError(409, 'OFFER_NOT_PENDING', `Offer is already ${row.status}`);
      }
      await tx.query(
        `UPDATE dispatch_offers SET status = 'REJECTED', responded_at = $1 WHERE id = $2`,
        [nowIso, offerId]
      );
      return row;
    });

    await this.dispatchQueue.enqueue({
      type: 'DISPATCH_ORDER',
      orderId: offer.order_id,
      attempt: offer.attempt + 1,
      excludedRiderIds: [riderId],
    });

    return { offer_id: offerId, order_id: offer.order_id, status: 'REJECTED' };
  }
}
