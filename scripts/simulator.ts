/**
 * G2: Tomato Live Load Simulator
 * Creates 200 orders and 100 moving riders (configurable via env/CLI flags),
 * drives the full order + payment webhook + async dispatch + pickup + delivery lifecycle,
 * and verifies zero double assignments and zero capacity violations.
 *
 * Usage:
 *   npm run simulate
 *   npm run simulate -- --url https://your-live-link.onrender.com --orders 200 --riders 100 --secret whsec_...
 */
import crypto from 'node:crypto';

function getArg(flag: string, fallback: string): string {
  const idx = process.argv.indexOf(flag);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const BASE_URL = getArg('--url', process.env.SIM_URL || 'http://localhost:3000').replace(/\/$/, '');
const NUM_ORDERS = Number.parseInt(getArg('--orders', process.env.SIM_ORDERS || '200'), 10);
const NUM_RIDERS = Number.parseInt(getArg('--riders', process.env.SIM_RIDERS || '100'), 10);
const NUM_RESTAURANTS = Number.parseInt(getArg('--restaurants', '10'), 10);
const RIDER_CAPACITY = Number.parseInt(getArg('--capacity', '2'), 10);
const WEBHOOK_SECRET = getArg(
  '--secret',
  process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_change_me'
);

const CENTER = { lat: 12.9716, lng: 77.5946 };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function signWebhook(secret: string, ts: number, rawBody: string): string {
  const hmac = crypto.createHmac('sha256', secret);
  hmac.update(`${ts}.${rawBody}`);
  return hmac.digest('hex');
}

async function reqJson(
  path: string,
  opts: { method?: string; token?: string; body?: unknown; rawBody?: string; headers?: Record<string, string> } = {}
) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  let payload: string | undefined;
  if (opts.rawBody !== undefined) {
    payload = opts.rawBody;
    headers['Content-Type'] = 'application/json';
  } else if (opts.body !== undefined) {
    payload = JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`${BASE_URL}${path}`, {
    method: opts.method ?? 'GET',
    headers,
    body: payload,
  });
  const json = (await res.json().catch(() => null)) as any;
  return { status: res.status, json };
}

async function runPool<T>(items: T[], concurrency: number, fn: (item: T, idx: number) => Promise<void>) {
  let index = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const current = index++;
      if (current >= items.length) break;
      await fn(items[current], current);
    }
  });
  await Promise.all(workers);
}

async function main(): Promise<void> {
  console.log(
    `[simulator] starting against ${BASE_URL} | orders=${NUM_ORDERS} riders=${NUM_RIDERS} restaurants=${NUM_RESTAURANTS} capacity=${RIDER_CAPACITY}`
  );
  const startMs = Date.now();

  // 1. Provision actors via eval hook.
  const actorsRes = await reqJson('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: Math.min(NUM_ORDERS, 50),
      near: CENTER,
      rider_capacity: RIDER_CAPACITY,
    },
  });
  if (actorsRes.status !== 201) {
    throw new Error(
      `Failed to provision actors (HTTP ${actorsRes.status}). Ensure ENABLE_EVAL_HOOKS=true.`
    );
  }
  const { riders, restaurants, customers } = actorsRes.json as {
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };

  // Track rider positions & loads locally to verify invariants client-side too.
  const riderState = riders.map((r, i) => ({
    ...r,
    lat: CENTER.lat + Math.sin(i * 0.37) * 0.015,
    lng: CENTER.lng + Math.cos(i * 0.37) * 0.015,
    activeOrders: new Set<string>(),
  }));
  const orderAssignments = new Map<string, string>();
  const deliveredOrders = new Set<string>();
  const orderReadyAt = new Map<string, number>();
  const dispatchLatenciesMs: number[] = [];
  let doubleAssignments = 0;
  let capacityViolations = 0;
  let batchedOrders = 0;

  // 2. Place, pay (signed webhook), and mark orders READY.
  console.log(`[simulator] creating, paying, and marking ${NUM_ORDERS} orders READY...`);
  const ordersToTrack: Array<{
    id: string;
    total: number;
    restaurantToken: string;
    customerToken: string;
  }> = [];

  await runPool(Array.from({ length: NUM_ORDERS }, (_, i) => i), 20, async (idx) => {
    const customer = customers[idx % customers.length];
    const restaurant = restaurants[idx % restaurants.length];
    const dropoff = {
      lat: CENTER.lat + (Math.random() - 0.5) * 0.04,
      lng: CENTER.lng + (Math.random() - 0.5) * 0.04,
      address: `Sim Street #${idx + 1}`,
    };

    const created = await reqJson('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': `sim-${startMs}-${idx}` },
      body: {
        restaurant_id: restaurant.id,
        items: [
          { name: 'Veg Thali', quantity: 1 + (idx % 2), unit_price: 180 },
        ],
        dropoff,
      },
    });
    if (created.status !== 201) {
      throw new Error(`Order create failed (${created.status}): ${JSON.stringify(created.json)}`);
    }

    const orderId = created.json.id as string;
    const total = created.json.total as number;

    const ts = Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: `evt_sim_${startMs}_${idx}`,
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: total },
    });
    const sig = signWebhook(WEBHOOK_SECRET, ts, rawBody);
    const payRes = await reqJson('/api/payments/webhook', {
      method: 'POST',
      rawBody,
      headers: { 'X-Signature': `t=${ts},v1=${sig}` },
    });
    if (payRes.status !== 200) {
      throw new Error(`Webhook failed (${payRes.status}): ${JSON.stringify(payRes.json)}`);
    }

    orderReadyAt.set(orderId, Date.now());
    const readyRes = await reqJson(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' },
    });
    if (readyRes.status !== 200) {
      throw new Error(`READY transition failed (${readyRes.status}): ${JSON.stringify(readyRes.json)}`);
    }

    ordersToTrack.push({
      id: orderId,
      total,
      restaurantToken: restaurant.token,
      customerToken: customer.token,
    });
  });

  // 3. Simulate moving riders pinging locations, accepting offers, picking up, and delivering.
  console.log(`[simulator] driving ${NUM_RIDERS} moving riders to fulfill ${NUM_ORDERS} orders...`);
  const maxSimMs = 120_000;
  let tick = 0;

  while (deliveredOrders.size < NUM_ORDERS && Date.now() - startMs < maxSimMs) {
    tick += 1;
    await runPool(riderState, 25, async (r) => {
      // Simulate movement ping
      r.lat += (Math.random() - 0.5) * 0.002;
      r.lng += (Math.random() - 0.5) * 0.002;
      await reqJson(`/api/riders/${r.id}/location`, {
        method: 'POST',
        token: r.token,
        body: {
          lat: r.lat,
          lng: r.lng,
          heading: Math.floor(Math.random() * 360),
          speed_mps: 6 + Math.random() * 4,
        },
      });

      // Check & accept pending offers
      const offersRes = await reqJson(`/api/riders/${r.id}/offers`, { token: r.token });
      if (offersRes.status === 200 && Array.isArray(offersRes.json?.offers)) {
        for (const offer of offersRes.json.offers) {
          const acc = await reqJson(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
            method: 'POST',
            token: r.token,
          });
          if (acc.status === 200) {
            if (orderAssignments.has(offer.order_id)) {
              doubleAssignments += 1;
            }
            orderAssignments.set(offer.order_id, r.id);
            r.activeOrders.add(offer.order_id);
            if (r.activeOrders.size > r.capacity) {
              capacityViolations += 1;
            }
            if (acc.json.batch_id) batchedOrders += 1;
            const readyTs = orderReadyAt.get(offer.order_id);
            if (readyTs) dispatchLatenciesMs.push(Date.now() - readyTs);
          }
        }
      }

      // Advance active orders: READY -> PICKED_UP -> DELIVERED
      for (const orderId of Array.from(r.activeOrders)) {
        const pickup = await reqJson(`/api/orders/${orderId}/status`, {
          method: 'POST',
          token: r.token,
          body: { status: 'PICKED_UP' },
        });
        if (pickup.status === 200 || pickup.status === 409) {
          const delivered = await reqJson(`/api/orders/${orderId}/status`, {
            method: 'POST',
            token: r.token,
            body: { status: 'DELIVERED' },
          });
          if (delivered.status === 200) {
            r.activeOrders.delete(orderId);
            deliveredOrders.add(orderId);
          }
        }
      }
    });

    if (tick % 3 === 0 || deliveredOrders.size === NUM_ORDERS) {
      console.log(
        `[simulator] tick=${tick} assigned=${orderAssignments.size}/${NUM_ORDERS} delivered=${deliveredOrders.size}/${NUM_ORDERS} batched=${batchedOrders}`
      );
    }

    if (deliveredOrders.size < NUM_ORDERS) await sleep(500);
  }

  const elapsedSec = ((Date.now() - startMs) / 1000).toFixed(2);
  const avgLatency =
    dispatchLatenciesMs.length > 0
      ? Math.round(dispatchLatenciesMs.reduce((a, b) => a + b, 0) / dispatchLatenciesMs.length)
      : 0;

  console.log('\n================ SIMULATION REPORT ================');
  console.log(`Elapsed time:          ${elapsedSec}s`);
  console.log(`Orders created:        ${ordersToTrack.length}`);
  console.log(`Orders assigned:       ${orderAssignments.size}`);
  console.log(`Orders delivered:      ${deliveredOrders.size}`);
  console.log(`Batched assignments:   ${batchedOrders}`);
  console.log(`Avg ready->assign:     ${avgLatency} ms`);
  console.log(`Double assignments:    ${doubleAssignments}`);
  console.log(`Capacity violations:   ${capacityViolations}`);
  console.log('===================================================\n');

  if (doubleAssignments > 0 || capacityViolations > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[simulator] failed:', err);
  process.exit(1);
});
