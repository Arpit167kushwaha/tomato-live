import { AppError } from '../../errors/AppError';
import { DbAdapter, DbClient, isUniqueConstraintError } from '../../infra/db';
import { LocationStore } from '../../infra/geo/locationStore';
import { EventBus } from '../../infra/pubsub/eventBus';
import { DispatchQueue } from '../../infra/queue/dispatchQueue';
import {
  ALLOWED_TRANSITIONS,
  DelayReason,
  LatLng,
  OrderItem,
  OrderRecord,
  OrderStatus,
  PaymentStatus,
  StatusHistoryEntry,
  UserRole,
} from '../../types/domain';
import { canonicalJsonHash, generateId } from '../../utils/crypto';
import { calculateEta, round2 } from '../../utils/geo';

interface RawOrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  batch_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  items_json: string;
  subtotal: number;
  surge_multiplier: number;
  total: number;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  dropoff_address: string | null;
  notes: string | null;
  status_history_json: string;
  eta_seconds: number | null;
  delay_reason: DelayReason | null;
  assigned_at: string | Date | null;
  ready_at: string | Date | null;
  picked_up_at: string | Date | null;
  delivered_at: string | Date | null;
  created_at: string | Date;
  updated_at: string | Date;
}

function toIso(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

export function mapOrderRow(row: RawOrderRow): OrderRecord {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    batch_id: row.batch_id,
    status: row.status,
    payment_status: row.payment_status,
    items: JSON.parse(row.items_json) as OrderItem[],
    subtotal: Number(row.subtotal),
    surge_multiplier: Number(row.surge_multiplier),
    total: Number(row.total),
    pickup_lat: Number(row.pickup_lat),
    pickup_lng: Number(row.pickup_lng),
    dropoff_lat: Number(row.dropoff_lat),
    dropoff_lng: Number(row.dropoff_lng),
    dropoff_address: row.dropoff_address,
    notes: row.notes,
    status_history: JSON.parse(row.status_history_json) as StatusHistoryEntry[],
    eta_seconds: row.eta_seconds !== null && row.eta_seconds !== undefined ? Number(row.eta_seconds) : null,
    delay_reason: row.delay_reason,
    assigned_at: toIso(row.assigned_at),
    ready_at: toIso(row.ready_at),
    picked_up_at: toIso(row.picked_up_at),
    delivered_at: toIso(row.delivered_at),
    created_at: toIso(row.created_at) ?? new Date().toISOString(),
    updated_at: toIso(row.updated_at) ?? new Date().toISOString(),
  };
}

export function serializeOrder(
  order: OrderRecord,
  riderLocation?: { lat: number; lng: number; heading: number | null; speed_mps: number | null } | null
) {
  const eta = calculateEta({
    status: order.status,
    pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
    dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
    riderLocation: riderLocation ? { lat: riderLocation.lat, lng: riderLocation.lng } : null,
    riderSpeedMps: riderLocation?.speed_mps ?? null,
    surgeMultiplier: order.surge_multiplier,
  });

  return {
    id: order.id,
    status: order.status,
    total: order.total,
    subtotal: order.subtotal,
    surge_multiplier: order.surge_multiplier,
    payment_status: order.payment_status,
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    rider_id: order.rider_id,
    batch_id: order.batch_id,
    items: order.items,
    pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
    dropoff: {
      lat: order.dropoff_lat,
      lng: order.dropoff_lng,
      address: order.dropoff_address,
    },
    notes: order.notes,
    rider_location: riderLocation ?? null,
    eta_seconds: eta.eta_seconds,
    eta_minutes: eta.eta_minutes,
    eta_phase: eta.phase,
    delay_reason: order.delay_reason,
    status_history: order.status_history,
    assigned_at: order.assigned_at,
    ready_at: order.ready_at,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    created_at: order.created_at,
    updated_at: order.updated_at,
  };
}

export interface CreateOrderInput {
  customerId: string;
  idempotencyKey: string;
  restaurantId: string;
  items: OrderItem[];
  dropoff: LatLng & { address?: string };
  notes?: string;
}

export class OrderService {
  constructor(
    private readonly db: DbAdapter,
    private readonly locationStore: LocationStore,
    private readonly dispatchQueue: DispatchQueue,
    private readonly eventBus: EventBus,
    private readonly getSurgeMultiplier: (location: LatLng) => Promise<number>
  ) {}

  async createOrder(
    input: CreateOrderInput
  ): Promise<{ order: ReturnType<typeof serializeOrder>; statusCode: number; replayed: boolean }> {
    const requestHash = canonicalJsonHash({
      restaurant_id: input.restaurantId,
      items: input.items,
      dropoff: input.dropoff,
      notes: input.notes ?? null,
    });

    const replayFromKey = async (tx: DbClient) => {
      const existing = await tx.query<{
        request_hash: string;
        response_status: number;
        response_json: string;
      }>(
        `SELECT request_hash, response_status, response_json
         FROM idempotency_keys WHERE user_id = $1 AND idem_key = $2`,
        [input.customerId, input.idempotencyKey]
      );
      if (existing.rowCount === 0) return null;
      const row = existing.rows[0];
      if (row.request_hash !== requestHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_KEY_REUSED',
          'Idempotency-Key was already used with a different request payload'
        );
      }
      return {
        order: JSON.parse(row.response_json) as ReturnType<typeof serializeOrder>,
        statusCode: Number(row.response_status),
        replayed: true,
      };
    };

    try {
      const result = await this.db.withTransaction(async (tx) => {
        const replayed = await replayFromKey(tx);
        if (replayed) return replayed;

        const restRes = await tx.query<{ id: string; lat: number; lng: number }>(
          `SELECT id, lat, lng FROM restaurants WHERE id = $1`,
          [input.restaurantId]
        );
        const restaurant = restRes.rows[0];
        if (!restaurant) {
          throw new AppError(404, 'NOT_FOUND', `Restaurant '${input.restaurantId}' not found`);
        }

        const subtotal = round2(
          input.items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0)
        );
        const total = subtotal;
        const surgeMultiplier = await this.getSurgeMultiplier({
          lat: Number(restaurant.lat),
          lng: Number(restaurant.lng),
        });

        const now = new Date().toISOString();
        const orderId = generateId('ord');
        const history: StatusHistoryEntry[] = [
          { status: 'PLACED', at: now, by_role: 'customer' },
        ];
        const initialEta = calculateEta({
          status: 'PLACED',
          pickup: { lat: Number(restaurant.lat), lng: Number(restaurant.lng) },
          dropoff: { lat: input.dropoff.lat, lng: input.dropoff.lng },
          surgeMultiplier,
        });

        await tx.query(
          `INSERT INTO orders (
            id, customer_id, restaurant_id, status, payment_status,
            items_json, subtotal, surge_multiplier, total,
            pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, dropoff_address,
            notes, status_history_json, eta_seconds, created_at, updated_at
          ) VALUES (
            $1, $2, $3, 'PLACED', 'PENDING',
            $4, $5, $6, $7,
            $8, $9, $10, $11, $12,
            $13, $14, $15, $16, $17
          )`,
          [
            orderId,
            input.customerId,
            input.restaurantId,
            JSON.stringify(input.items),
            subtotal,
            surgeMultiplier,
            total,
            Number(restaurant.lat),
            Number(restaurant.lng),
            input.dropoff.lat,
            input.dropoff.lng,
            input.dropoff.address ?? null,
            input.notes ?? null,
            JSON.stringify(history),
            initialEta.eta_seconds,
            now,
            now,
          ]
        );

        const orderRecord: OrderRecord = {
          id: orderId,
          customer_id: input.customerId,
          restaurant_id: input.restaurantId,
          rider_id: null,
          batch_id: null,
          status: 'PLACED',
          payment_status: 'PENDING',
          items: input.items,
          subtotal,
          surge_multiplier: surgeMultiplier,
          total,
          pickup_lat: Number(restaurant.lat),
          pickup_lng: Number(restaurant.lng),
          dropoff_lat: input.dropoff.lat,
          dropoff_lng: input.dropoff.lng,
          dropoff_address: input.dropoff.address ?? null,
          notes: input.notes ?? null,
          status_history: history,
          eta_seconds: initialEta.eta_seconds,
          delay_reason: null,
          assigned_at: null,
          ready_at: null,
          picked_up_at: null,
          delivered_at: null,
          created_at: now,
          updated_at: now,
        };

        const serialized = serializeOrder(orderRecord, null);

        await tx.query(
          `INSERT INTO idempotency_keys (user_id, idem_key, request_hash, order_id, response_status, response_json, created_at)
           VALUES ($1, $2, $3, $4, 201, $5, $6)`,
          [
            input.customerId,
            input.idempotencyKey,
            requestHash,
            orderId,
            JSON.stringify(serialized),
            now,
          ]
        );

        return { order: serialized, statusCode: 201, replayed: false };
      });

      return result;
    } catch (err) {
      // Handle rare concurrent race on idempotency_keys primary key in Postgres.
      if (isUniqueConstraintError(err)) {
        const replayed = await replayFromKey(this.db);
        if (replayed) return replayed;
      }
      throw err;
    }
  }

  async getOrderById(orderId: string): Promise<OrderRecord | null> {
    const res = await this.db.query<RawOrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
    if (res.rowCount === 0) return null;
    return mapOrderRow(res.rows[0]);
  }

  async getSerializedOrder(orderId: string) {
    const order = await this.getOrderById(orderId);
    if (!order) return null;
    const riderLoc = order.rider_id ? await this.locationStore.getLocation(order.rider_id) : null;
    return serializeOrder(
      order,
      riderLoc
        ? {
            lat: riderLoc.lat,
            lng: riderLoc.lng,
            heading: riderLoc.heading,
            speed_mps: riderLoc.speed_mps,
          }
        : null
    );
  }

  async canUserAccessOrder(
    order: OrderRecord,
    user: { id: string; role: UserRole }
  ): Promise<boolean> {
    if (user.role === 'admin') return true;
    if (user.role === 'customer' && order.customer_id === user.id) return true;
    if (user.role === 'rider') {
      if (order.rider_id === user.id) return true;
      // Allow riders with a pending offer for this order to inspect pickup/dropoff.
      const offerRes = await this.db.query(
        `SELECT 1 FROM dispatch_offers WHERE order_id = $1 AND rider_id = $2 AND status = 'PENDING'`,
        [order.id, user.id]
      );
      return offerRes.rowCount > 0;
    }
    if (user.role === 'restaurant') {
      const restRes = await this.db.query<{ owner_id: string }>(
        `SELECT owner_id FROM restaurants WHERE id = $1`,
        [order.restaurant_id]
      );
      const rest = restRes.rows[0];
      return Boolean(rest && (rest.owner_id === user.id || order.restaurant_id === user.id));
    }
    return false;
  }

  async listOrders(params: {
    user: { id: string; role: UserRole };
    status?: OrderStatus;
    limit?: number;
  }) {
    const limit = Math.min(200, Math.max(1, params.limit ?? 50));
    const conditions: string[] = [];
    const values: unknown[] = [];

    if (params.user.role === 'customer') {
      values.push(params.user.id);
      conditions.push(`o.customer_id = $${values.length}`);
    } else if (params.user.role === 'rider') {
      values.push(params.user.id);
      conditions.push(`o.rider_id = $${values.length}`);
    } else if (params.user.role === 'restaurant') {
      values.push(params.user.id);
      conditions.push(`(r.owner_id = $${values.length} OR o.restaurant_id = $${values.length})`);
    }

    if (params.status) {
      values.push(params.status);
      conditions.push(`o.status = $${values.length}`);
    }

    values.push(limit);
    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `
      SELECT o.* FROM orders o
      JOIN restaurants r ON r.id = o.restaurant_id
      ${whereClause}
      ORDER BY o.created_at DESC
      LIMIT $${values.length}
    `;
    const res = await this.db.query<RawOrderRow>(sql, values);
    return res.rows.map((row) => serializeOrder(mapOrderRow(row), null));
  }

  async transitionStatus(params: {
    orderId: string;
    targetStatus: OrderStatus;
    actor: { id: string; role: UserRole };
    reason?: string;
  }) {
    const { orderId, targetStatus, actor, reason } = params;

    const updatedOrder = await this.db.withTransaction(async (tx) => {
      const orderRes = await tx.query<RawOrderRow>(
        `SELECT * FROM orders WHERE id = $1${tx.forUpdate()}`,
        [orderId]
      );
      if (orderRes.rowCount === 0) {
        throw new AppError(404, 'NOT_FOUND', `Order '${orderId}' not found`);
      }

      const order = mapOrderRow(orderRes.rows[0]);

      // 1. Validate legal state machine transition.
      const allowed = ALLOWED_TRANSITIONS[order.status];
      if (!allowed.includes(targetStatus)) {
        throw new AppError(
          409,
          'INVALID_TRANSITION',
          `Cannot transition order from ${order.status} to ${targetStatus}`,
          { from: order.status, to: targetStatus, allowed }
        );
      }

      // 2. Validate role & ownership for each transition.
      const isOwnerRestaurant = async (): Promise<boolean> => {
        if (actor.role === 'admin') return true;
        if (actor.role !== 'restaurant') return false;
        const r = await tx.query<{ owner_id: string }>(
          `SELECT owner_id FROM restaurants WHERE id = $1`,
          [order.restaurant_id]
        );
        return Boolean(r.rows[0] && (r.rows[0].owner_id === actor.id || order.restaurant_id === actor.id));
      };

      if (targetStatus === 'ACCEPTED') {
        if (!(await isOwnerRestaurant())) {
          throw new AppError(403, 'FORBIDDEN', 'Only the restaurant or admin can accept this order');
        }
        if (order.payment_status !== 'PAID') {
          throw new AppError(
            402,
            'PAYMENT_REQUIRED',
            'Order cannot be accepted before payment succeeds',
            { payment_status: order.payment_status }
          );
        }
      } else if (targetStatus === 'READY') {
        if (!(await isOwnerRestaurant())) {
          throw new AppError(403, 'FORBIDDEN', 'Only the restaurant or admin can mark order READY');
        }
      } else if (targetStatus === 'PICKED_UP') {
        if (actor.role !== 'admin' && (actor.role !== 'rider' || order.rider_id !== actor.id)) {
          throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider or admin can mark order PICKED_UP');
        }
        if (!order.rider_id) {
          throw new AppError(409, 'INVALID_TRANSITION', 'Cannot pick up an order with no assigned rider');
        }
      } else if (targetStatus === 'DELIVERED') {
        if (actor.role !== 'admin' && (actor.role !== 'rider' || order.rider_id !== actor.id)) {
          throw new AppError(403, 'FORBIDDEN', 'Only the assigned rider or admin can mark order DELIVERED');
        }
      } else if (targetStatus === 'CANCELLED') {
        const isCustomerOwner = actor.role === 'customer' && order.customer_id === actor.id;
        const restOwner = await isOwnerRestaurant();
        if (order.status === 'READY' && !restOwner) {
          throw new AppError(
            403,
            'FORBIDDEN',
            'Orders that are already READY can only be cancelled by the restaurant or admin'
          );
        }
        if (!isCustomerOwner && !restOwner && actor.role !== 'admin') {
          throw new AppError(403, 'FORBIDDEN', 'Not authorized to cancel this order');
        }
      }

      const now = new Date().toISOString();
      const history: StatusHistoryEntry[] = [
        ...order.status_history,
        { status: targetStatus, at: now, by_role: actor.role, ...(reason ? { reason } : {}) },
      ];

      const readyAt = targetStatus === 'READY' ? now : order.ready_at;
      const pickedUpAt = targetStatus === 'PICKED_UP' ? now : order.picked_up_at;
      const deliveredAt = targetStatus === 'DELIVERED' ? now : order.delivered_at;
      const delayReason: DelayReason | null =
        targetStatus === 'CANCELLED' ? 'ORDER_CANCELLED' : targetStatus === 'DELIVERED' ? 'ON_TIME' : order.delay_reason;

      const riderLoc = order.rider_id ? await this.locationStore.getLocation(order.rider_id) : null;
      const eta = calculateEta({
        status: targetStatus,
        pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
        dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
        riderSpeedMps: riderLoc?.speed_mps ?? null,
        surgeMultiplier: order.surge_multiplier,
      });

      await tx.query(
        `UPDATE orders
         SET status = $1,
             status_history_json = $2,
             ready_at = $3,
             picked_up_at = $4,
             delivered_at = $5,
             eta_seconds = $6,
             delay_reason = $7,
             updated_at = $8
         WHERE id = $9`,
        [
          targetStatus,
          JSON.stringify(history),
          readyAt,
          pickedUpAt,
          deliveredAt,
          eta.eta_seconds,
          delayReason,
          now,
          orderId,
        ]
      );

      // Release rider capacity atomically when order completes or cancels after assignment.
      if ((targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') && order.rider_id) {
        await tx.query(
          `UPDATE riders
           SET active_load = CASE WHEN active_load > 0 THEN active_load - 1 ELSE 0 END,
               updated_at = $1
           WHERE id = $2`,
          [now, order.rider_id]
        );
      }

      if (targetStatus === 'CANCELLED') {
        await tx.query(
          `UPDATE dispatch_offers
           SET status = 'CANCELLED', responded_at = $1
           WHERE order_id = $2 AND status = 'PENDING'`,
          [now, orderId]
        );
      }

      return {
        ...order,
        status: targetStatus,
        status_history: history,
        ready_at: readyAt,
        picked_up_at: pickedUpAt,
        delivered_at: deliveredAt,
        eta_seconds: eta.eta_seconds,
        delay_reason: delayReason,
        updated_at: now,
      };
    });

    // CRITICAL (Architecture): Dispatch is NEVER executed inside the HTTP request.
    // Once DB commits READY status, enqueue an async job for the dispatch worker.
    if (targetStatus === 'READY' && !updatedOrder.rider_id) {
      await this.dispatchQueue.enqueue({
        type: 'DISPATCH_ORDER',
        orderId: updatedOrder.id,
        attempt: 1,
        excludedRiderIds: [],
      });
    }

    const riderLoc = updatedOrder.rider_id
      ? await this.locationStore.getLocation(updatedOrder.rider_id)
      : null;
    const serialized = serializeOrder(
      updatedOrder,
      riderLoc
        ? {
            lat: riderLoc.lat,
            lng: riderLoc.lng,
            heading: riderLoc.heading,
            speed_mps: riderLoc.speed_mps,
          }
        : null
    );

    await this.eventBus.publish(updatedOrder.id, {
      type: 'status.updated',
      order_id: updatedOrder.id,
      timestamp: updatedOrder.updated_at,
      data: {
        status: updatedOrder.status,
        eta_seconds: serialized.eta_seconds,
        eta_minutes: serialized.eta_minutes,
        eta_phase: serialized.eta_phase,
        rider_id: updatedOrder.rider_id,
      },
    });

    return serialized;
  }
}
