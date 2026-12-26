import { AppConfig } from '../../config';
import { DbAdapter } from '../../infra/db';
import { LocationStore } from '../../infra/geo/locationStore';
import { DelayReason, OrderStatus, SLA_MINUTES } from '../../types/domain';
import { calculateEta, round2 } from '../../utils/geo';
import { SurgeService } from '../dispatch/surgeService';
import { OrderService } from '../orders/orderService';

export interface ToolExecutionRecord {
  tool: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
}

export interface SupportToolContext {
  db: DbAdapter;
  orderService: OrderService;
  locationStore: LocationStore;
  surgeService: SurgeService;
  config: AppConfig;
}

function minutesSince(iso: string | null | undefined, nowMs: number): number {
  if (!iso) return 0;
  return round2(Math.max(0, (nowMs - new Date(iso).getTime()) / 60000));
}

export const SUPPORT_TOOL_DECLARATIONS = [
  {
    name: 'get_order_status',
    description:
      'Fetch the authoritative current status, payment status, items, total, batch_id, and timestamps for an order.',
    parameters: {
      type: 'object',
      properties: {
        order_id: { type: 'string', description: 'The order ID (e.g. ord_...)' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_rider_and_eta',
    description:
      'Fetch assigned rider online status, heartbeat age, live coordinates, distance, and calculated ETA for an order.',
    parameters: {
      type: 'object',
      properties: {
        order_id: { type: 'string', description: 'The order ID' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_dispatch_offers',
    description:
      'Inspect dispatch offer counts (pending, expired, rejected, accepted) for an order to diagnose assignment delays.',
    parameters: {
      type: 'object',
      properties: {
        order_id: { type: 'string', description: 'The order ID' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'classify_delay_reason',
    description:
      'Classify the operational delay reason for an order based on real timestamps, offers, rider heartbeat, and zone surge.',
    parameters: {
      type: 'object',
      properties: {
        order_id: { type: 'string', description: 'The order ID' },
      },
      required: ['order_id'],
    },
  },
] as const;

export async function runSupportTool(
  ctx: SupportToolContext,
  toolName: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const orderId = String(args.order_id ?? '');
  if (!orderId) return { error: 'order_id is required' };

  switch (toolName) {
    case 'get_order_status': {
      const order = await ctx.orderService.getOrderById(orderId);
      if (!order) return { found: false, order_id: orderId };
      return {
        found: true,
        order_id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        total: order.total,
        surge_multiplier: order.surge_multiplier,
        rider_id: order.rider_id,
        batch_id: order.batch_id,
        items_count: order.items.reduce((s, i) => s + i.quantity, 0),
        created_at: order.created_at,
        ready_at: order.ready_at,
        assigned_at: order.assigned_at,
        picked_up_at: order.picked_up_at,
        delivered_at: order.delivered_at,
        status_history: order.status_history,
      };
    }

    case 'get_rider_and_eta': {
      const order = await ctx.orderService.getOrderById(orderId);
      if (!order) return { found: false, order_id: orderId };
      if (!order.rider_id) {
        const eta = calculateEta({
          status: order.status,
          pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
          dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
          surgeMultiplier: order.surge_multiplier,
        });
        return {
          found: true,
          rider_assigned: false,
          eta_minutes: eta.eta_minutes,
          eta_seconds: eta.eta_seconds,
          phase: eta.phase,
        };
      }

      const riderLoc = await ctx.locationStore.getLocation(order.rider_id);
      const maxAgeMs = ctx.config.riderOfflineSeconds * 1000;
      const nowMs = Date.now();
      const heartbeatAgeSec = riderLoc
        ? Math.max(0, Math.round((nowMs - riderLoc.timestamp_ms) / 1000))
        : null;
      const isOnline = riderLoc ? nowMs - riderLoc.timestamp_ms <= maxAgeMs : false;

      const eta = calculateEta({
        status: order.status,
        pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
        dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
        riderSpeedMps: riderLoc?.speed_mps ?? null,
        surgeMultiplier: order.surge_multiplier,
      });

      return {
        found: true,
        rider_assigned: true,
        rider_id: order.rider_id,
        rider_online: isOnline,
        heartbeat_age_seconds: heartbeatAgeSec,
        rider_location: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
        distance_km: eta.distance_km,
        eta_seconds: eta.eta_seconds,
        eta_minutes: eta.eta_minutes,
        phase: eta.phase,
      };
    }

    case 'get_dispatch_offers': {
      const res = await ctx.db.query<{ status: string; count: string | number }>(
        `SELECT status, COUNT(*) AS count FROM dispatch_offers WHERE order_id = $1 GROUP BY status`,
        [orderId]
      );
      const counts: Record<string, number> = {
        PENDING: 0,
        ACCEPTED: 0,
        REJECTED: 0,
        EXPIRED: 0,
        CANCELLED: 0,
      };
      for (const row of res.rows) {
        counts[row.status] = Number(row.count);
      }
      return {
        order_id: orderId,
        offer_counts: counts,
        total_offers: Object.values(counts).reduce((a, b) => a + b, 0),
      };
    }

    case 'classify_delay_reason': {
      return classifyOrderDelay(ctx, orderId);
    }

    default:
      return { error: `Unknown tool: ${toolName}` };
  }
}

export async function classifyOrderDelay(
  ctx: SupportToolContext,
  orderId: string
): Promise<Record<string, unknown>> {
  const order = await ctx.orderService.getOrderById(orderId);
  if (!order) return { found: false, order_id: orderId };

  const nowMs = Date.now();
  const offersRes = await ctx.db.query<{ status: string; count: string | number }>(
    `SELECT status, COUNT(*) AS count FROM dispatch_offers WHERE order_id = $1 GROUP BY status`,
    [orderId]
  );
  const offerCounts: Record<string, number> = {};
  for (const r of offersRes.rows) offerCounts[r.status] = Number(r.count);

  const surge = await ctx.surgeService.computeZoneSurge(
    { lat: order.pickup_lat, lng: order.pickup_lng },
    ctx.config.dispatchBaseRadiusKm
  );

  let reason: DelayReason = 'ON_TIME';
  let explanation = 'Order is progressing within normal SLA targets.';
  let isDelayed = false;

  if (order.status === 'CANCELLED') {
    reason = 'ORDER_CANCELLED';
    explanation = 'This order was cancelled and will not be delivered.';
  } else if (order.status === 'DELIVERED') {
    reason = 'ON_TIME';
    explanation = 'Order has already been delivered.';
  } else if (order.status === 'PLACED') {
    const ageMin = minutesSince(order.created_at, nowMs);
    if (order.payment_status !== 'PAID') {
      reason = 'PAYMENT_PENDING';
      isDelayed = ageMin > SLA_MINUTES.PAYMENT_AND_ACCEPT;
      explanation = `Order is awaiting successful payment (current payment_status: ${order.payment_status}, age: ${ageMin} min).`;
    } else if (ageMin > SLA_MINUTES.PAYMENT_AND_ACCEPT) {
      reason = 'RESTAURANT_ACCEPT_DELAY';
      isDelayed = true;
      explanation = `Payment succeeded, but restaurant has not accepted after ${ageMin} min (SLA: ${SLA_MINUTES.PAYMENT_AND_ACCEPT} min).`;
    }
  } else if (order.status === 'ACCEPTED') {
    const ageMin = minutesSince(order.updated_at, nowMs);
    if (ageMin > SLA_MINUTES.RESTAURANT_PREP) {
      reason = 'RESTAURANT_PREP_DELAY';
      isDelayed = true;
      explanation = `Restaurant has been preparing this order for ${ageMin} min (SLA: ${SLA_MINUTES.RESTAURANT_PREP} min).`;
    }
  } else if (order.status === 'READY' && !order.rider_id) {
    const waitingMin = minutesSince(order.ready_at ?? order.updated_at, nowMs);
    const expiredOrRejected = (offerCounts.EXPIRED ?? 0) + (offerCounts.REJECTED ?? 0);
    if (expiredOrRejected > 0) {
      reason = 'RIDER_OFFER_TIMEOUT';
      isDelayed = true;
      explanation = `${expiredOrRejected} rider offer(s) expired or were rejected while assigning this READY order (${waitingMin} min elapsed).`;
    } else if (surge.is_surge_active && surge.available_capacity === 0) {
      reason = 'SURGE_CONGESTION';
      isDelayed = true;
      explanation = `Zone is in ${surge.surge_multiplier}x surge with ${surge.demand_orders} unassigned order(s) and 0 free rider slots.`;
    } else if (waitingMin > SLA_MINUTES.DISPATCH_ASSIGN || surge.online_riders === 0) {
      reason = 'DISPATCH_NO_RIDERS_AVAILABLE';
      isDelayed = true;
      explanation = `No free online rider has accepted yet (${waitingMin} min since READY; ${surge.online_riders} online riders nearby).`;
    }
  } else if ((order.status === 'READY' || order.status === 'PICKED_UP') && order.rider_id) {
    const riderLoc = await ctx.locationStore.getLocation(order.rider_id);
    const maxAgeMs = ctx.config.riderOfflineSeconds * 1000;
    const isOffline = !riderLoc || nowMs - riderLoc.timestamp_ms > maxAgeMs;

    if (isOffline) {
      reason = 'RIDER_OFFLINE';
      isDelayed = true;
      const silentSec = riderLoc ? Math.round((nowMs - riderLoc.timestamp_ms) / 1000) : null;
      explanation =
        silentSec !== null
          ? `Assigned rider ${order.rider_id} has not sent a GPS ping for ${silentSec}s (offline threshold: ${ctx.config.riderOfflineSeconds}s).`
          : `Assigned rider ${order.rider_id} currently has no active GPS heartbeat.`;
    } else if (order.status === 'PICKED_UP') {
      const transitMin = minutesSince(order.picked_up_at, nowMs);
      if (transitMin > SLA_MINUTES.DELIVERY_TRANSIT) {
        reason = surge.is_surge_active ? 'SURGE_CONGESTION' : 'DELIVERY_IN_TRANSIT_SLOW';
        isDelayed = true;
        explanation = `Order has been in transit for ${transitMin} min (SLA: ${SLA_MINUTES.DELIVERY_TRANSIT} min).`;
      }
    } else if (order.status === 'READY') {
      const waitPickupMin = minutesSince(order.assigned_at ?? order.ready_at, nowMs);
      if (waitPickupMin > SLA_MINUTES.PICKUP_TRAVEL) {
        reason = surge.is_surge_active ? 'SURGE_CONGESTION' : 'DELIVERY_IN_TRANSIT_SLOW';
        isDelayed = true;
        explanation = `Rider ${order.rider_id} is assigned but hasn't picked up after ${waitPickupMin} min (SLA: ${SLA_MINUTES.PICKUP_TRAVEL} min).`;
      }
    }
  }

  // Persist latest classified delay reason for ops dashboards.
  await ctx.db.query(`UPDATE orders SET delay_reason = $1 WHERE id = $2`, [reason, orderId]);

  return {
    order_id: order.id,
    status: order.status as OrderStatus,
    delay_reason: reason,
    is_delayed: isDelayed,
    explanation,
    surge_multiplier: surge.surge_multiplier,
    online_riders_nearby: surge.online_riders,
    offer_counts: offerCounts,
  };
}
