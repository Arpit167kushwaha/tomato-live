import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { AppContext, createAppContext } from '../src/app';
import { loadConfig } from '../src/config';
import { computeWebhookSignature } from '../src/utils/crypto';

const TEST_WEBHOOK_SECRET = 'test_webhook_secret_for_integration_suite';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(fn: () => Promise<T | null | undefined>, timeoutMs = 4000, stepMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await sleep(stepMs);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe('Tomato Live Backend — Integration & Concurrency Suite', () => {
  let ctx: AppContext;
  let server: http.Server;
  let baseUrl: string;

  async function api(
    path: string,
    opts: {
      method?: string;
      token?: string;
      body?: unknown;
      rawBody?: string;
      headers?: Record<string, string>;
    } = {}
  ) {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
    let payload: string | undefined;
    if (opts.rawBody !== undefined) {
      payload = opts.rawBody;
      headers['Content-Type'] ??= 'application/json';
    } else if (opts.body !== undefined) {
      payload = JSON.stringify(opts.body);
      headers['Content-Type'] ??= 'application/json';
    }
    const resp = await fetch(`${baseUrl}${path}`, {
      method: opts.method ?? 'GET',
      headers,
      body: payload,
    });
    const text = await resp.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: resp.status, json, headers: resp.headers };
  }

  async function payOrder(
    orderId: string,
    amount: number,
    opts: { eventId?: string; secret?: string; timestampUnix?: number; type?: string } = {}
  ) {
    const eventId = opts.eventId ?? `evt_${Math.random().toString(36).slice(2, 12)}`;
    const timestampUnix = opts.timestampUnix ?? Math.floor(Date.now() / 1000);
    const rawBody = JSON.stringify({
      id: eventId,
      type: opts.type ?? 'payment.succeeded',
      data: { order_id: orderId, amount },
    });
    const sig = computeWebhookSignature(
      opts.secret ?? TEST_WEBHOOK_SECRET,
      timestampUnix,
      rawBody
    );
    return api('/api/payments/webhook', {
      method: 'POST',
      rawBody,
      headers: { 'X-Signature': `t=${timestampUnix},v1=${sig}` },
    });
  }

  async function createEvalActors(params: {
    riders?: number;
    restaurants?: number;
    customers?: number;
    near?: { lat: number; lng: number };
    rider_capacity?: number;
  }) {
    const res = await api('/api/eval/actors', {
      method: 'POST',
      body: params,
    });
    assert.equal(res.status, 201);
    return res.json as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
  }

  before(async () => {
    const config = loadConfig({
      port: 0,
      sqlitePath: ':memory:',
      databaseUrl: undefined,
      redisUrl: undefined,
      paymentWebhookSecret: TEST_WEBHOOK_SECRET,
      enableEvalHooks: true,
      enableBatching: true,
      enableSurge: true,
      enableRateLimit: true,
      rateLimitApiMax: 1000,
      rateLimitLocationMax: 5000,
      rateLimitAuthMax: 100,
      rateLimitSupportMax: 50,
      offerTtlSeconds: 1, // Fast 1s timeout for automated timeout/re-offer tests
      riderOfflineSeconds: 60,
      dispatchPollIntervalMs: 50,
    });

    ctx = await createAppContext(config);
    server = await new Promise<http.Server>((resolve) => {
      const s = ctx.app.listen(0, () => resolve(s));
    });
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await ctx.shutdown();
  });

  it('serves health check and OpenAPI docs at /docs and /openapi.json', async () => {
    const health = await api('/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.status, 'ok');

    const openapi = await api('/openapi.json');
    assert.equal(openapi.status, 200);
    assert.equal(openapi.json.openapi, '3.0.3');
    assert.ok(openapi.json.paths['/api/orders']);
    assert.ok(openapi.json.paths['/api/eval/actors']);
    assert.ok(openapi.json.paths['/api/payments/webhook']);

    const docs = await fetch(`${baseUrl}/docs/`);
    assert.equal(docs.status, 200);
  });

  it('enforces M1 auth, role checks, validation, and consistent error format', async () => {
    // Missing auth
    const noAuth = await api('/api/orders');
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.json.error.code, 'UNAUTHORIZED');
    assert.ok(noAuth.json.error.requestId);

    // Register customer & rider
    const cust = await api('/api/auth/register', {
      method: 'POST',
      body: { email: 'alice@test.local', password: 'password123', name: 'Alice', role: 'customer' },
    });
    assert.equal(cust.status, 201);
    assert.ok(cust.json.token);

    // Rider cannot create an order
    const actors = await createEvalActors({ riders: 1, restaurants: 1, customers: 0 });
    const forbidden = await api('/api/orders', {
      method: 'POST',
      token: actors.riders[0].token,
      headers: { 'Idempotency-Key': 'rider-fail-1' },
      body: {
        restaurant_id: actors.restaurants[0].id,
        items: [{ name: 'Idli', quantity: 1, unit_price: 60 }],
        dropoff: { lat: 12.975, lng: 77.602 },
      },
    });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.json.error.code, 'FORBIDDEN');

    // Invalid body returns structured Zod validation error
    const badBody = await api('/api/orders', {
      method: 'POST',
      token: cust.json.token,
      headers: { 'Idempotency-Key': 'bad-body-1' },
      body: { restaurant_id: '', items: [] },
    });
    assert.equal(badBody.status, 400);
    assert.equal(badBody.json.error.code, 'VALIDATION_ERROR');
  });

  it('enforces M2 idempotent order creation, state machine rules, and M6 payment webhook security', async () => {
    const actors = await createEvalActors({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.95, lng: 77.55 },
    });
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];

    const orderBody = {
      restaurant_id: restaurant.id,
      items: [{ name: 'Masala Dosa', quantity: 2, unit_price: 125 }],
      dropoff: { lat: 12.956, lng: 77.558, address: '12 MG Road' },
    };

    // Missing Idempotency-Key rejected
    const missingKey = await api('/api/orders', {
      method: 'POST',
      token: customer.token,
      body: orderBody,
    });
    assert.equal(missingKey.status, 400);
    assert.equal(missingKey.json.error.code, 'MISSING_IDEMPOTENCY_KEY');

    // Create order
    const created1 = await api('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': 'idem-order-abc' },
      body: orderBody,
    });
    assert.equal(created1.status, 201);
    assert.equal(created1.json.status, 'PLACED');
    assert.equal(created1.json.total, 250);
    const orderId = created1.json.id as string;

    // Duplicate retry with same key & payload returns SAME order
    const created2 = await api('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': 'idem-order-abc' },
      body: orderBody,
    });
    assert.equal(created2.status, 201);
    assert.equal(created2.json.id, orderId);
    assert.equal(created2.headers.get('x-idempotent-replay'), 'true');

    // Same key with DIFFERENT payload rejected (409)
    const conflictKey = await api('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': 'idem-order-abc' },
      body: { ...orderBody, notes: 'different payload' },
    });
    assert.equal(conflictKey.status, 409);
    assert.equal(conflictKey.json.error.code, 'IDEMPOTENCY_KEY_REUSED');

    // Accepting unpaid order rejected (402)
    const unpaidAccept = await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'ACCEPTED' },
    });
    assert.equal(unpaidAccept.status, 402);
    assert.equal(unpaidAccept.json.error.code, 'PAYMENT_REQUIRED');

    // Illegal jump PLACED -> READY rejected (409)
    const illegalJump = await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' },
    });
    assert.equal(illegalJump.status, 409);
    assert.equal(illegalJump.json.error.code, 'INVALID_TRANSITION');

    // Forged webhook signature rejected (401)
    const forged = await payOrder(orderId, 250, { secret: 'wrong_secret' });
    assert.equal(forged.status, 401);
    assert.equal(forged.json.error.code, 'PAYMENT_SIGNATURE_INVALID');

    // Replayed stale webhook timestamp rejected (401)
    const stale = await payOrder(orderId, 250, {
      timestampUnix: Math.floor(Date.now() / 1000) - 600,
    });
    assert.equal(stale.status, 401);
    assert.equal(stale.json.error.code, 'PAYMENT_TIMESTAMP_EXPIRED');

    // Amount mismatch rejected (400)
    const badAmount = await payOrder(orderId, 999);
    assert.equal(badAmount.status, 400);
    assert.equal(badAmount.json.error.code, 'PAYMENT_AMOUNT_MISMATCH');

    // Valid payment webhook marks PAID & ACCEPTED
    const paid = await payOrder(orderId, 250, { eventId: 'evt_unique_1001' });
    assert.equal(paid.status, 200);
    assert.equal(paid.json.duplicate, false);
    assert.equal(paid.json.order_status, 'ACCEPTED');

    // Duplicate delivery of same webhook event_id is processed idempotently
    const dup = await payOrder(orderId, 250, { eventId: 'evt_unique_1001' });
    assert.equal(dup.status, 200);
    assert.equal(dup.json.duplicate, true);
  });

  it('handles M3 location updates and 60s offline detection', async () => {
    const actors = await createEvalActors({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 13.02, lng: 77.62 },
    });
    const [freshRider, staleRider] = actors.riders;

    // Fresh ping keeps rider online
    const pingFresh = await api(`/api/riders/${freshRider.id}/location`, {
      method: 'POST',
      token: freshRider.token,
      body: { lat: 13.021, lng: 77.621, heading: 90, speed_mps: 8 },
    });
    assert.equal(pingFresh.status, 200);
    assert.equal(pingFresh.json.is_online, true);

    // Stale ping (> 60s silent) causes rider to go offline upon sweep
    const pingStale = await api(`/api/riders/${staleRider.id}/location`, {
      method: 'POST',
      token: staleRider.token,
      body: {
        lat: 13.021,
        lng: 77.621,
        timestamp: Date.now() - 90_000,
      },
    });
    assert.equal(pingStale.status, 200);

    await ctx.riderService.sweepOfflineRiders();

    const freshInfo = await api(`/api/riders/${freshRider.id}`, { token: freshRider.token });
    const staleInfo = await api(`/api/riders/${staleRider.id}`, { token: staleRider.token });
    assert.equal(freshInfo.json.is_online, true);
    assert.equal(staleInfo.json.is_online, false);

    // Restaurant nearby query only returns freshRider
    const nearby = await api(`/api/riders/nearby?lat=13.021&lng=77.621&radius_km=2`, {
      token: actors.restaurants[0].token,
    });
    assert.equal(nearby.status, 200);
    const ids = (nearby.json.riders as Array<{ rider_id: string }>).map((r) => r.rider_id);
    assert.ok(ids.includes(freshRider.id));
    assert.ok(!ids.includes(staleRider.id));
  });

  it('prevents double assignment and late accept after timeout (M4 + G1 race tests)', async () => {
    const actors = await createEvalActors({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.91, lng: 77.64 },
      rider_capacity: 1,
    });
    const customer = actors.customers[0];
    const restaurant = actors.restaurants[0];
    const [r1, r2] = actors.riders;

    // Place, pay, mark READY
    const orderRes = await api('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': 'race-timeout-1' },
      body: {
        restaurant_id: restaurant.id,
        items: [{ name: 'Biryani', quantity: 1, unit_price: 300 }],
        dropoff: { lat: 12.92, lng: 77.65 },
      },
    });
    const orderId = orderRes.json.id as string;
    await payOrder(orderId, 300);
    const readyRes = await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: restaurant.token,
      body: { status: 'READY' },
    });
    assert.equal(readyRes.status, 200);

    // Wait for first offer to land on either r1 or r2
    const firstOffer = await waitFor(async () => {
      for (const r of [r1, r2]) {
        const res = await api(`/api/riders/${r.id}/offers`, { token: r.token });
        if (res.json.offers.length > 0) {
          return { rider: r, offer: res.json.offers[0] };
        }
      }
      return null;
    });

    // Wait for offerTtlSeconds (1s) to expire so it times out and re-offers to the OTHER rider!
    await sleep(1300);

    // Late accept on expired offer MUST be rejected with 409 OFFER_EXPIRED
    const lateAccept = await api(
      `/api/riders/${firstOffer.rider.id}/offers/${firstOffer.offer.offer_id}/accept`,
      { method: 'POST', token: firstOffer.rider.token }
    );
    assert.equal(lateAccept.status, 409);
    assert.equal(lateAccept.json.error.code, 'OFFER_EXPIRED');

    // Second rider should now receive a fresh offer and accept cleanly
    const otherRider = firstOffer.rider.id === r1.id ? r2 : r1;
    const secondOffer = await waitFor(async () => {
      const res = await api(`/api/riders/${otherRider.id}/offers`, { token: otherRider.token });
      return res.json.offers[0] ?? null;
    });

    // Fire 10 simultaneous accept calls for the same offer — EXACTLY 1 must succeed!
    const acceptResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        api(`/api/riders/${otherRider.id}/offers/${secondOffer.offer_id}/accept`, {
          method: 'POST',
          token: otherRider.token,
        })
      )
    );
    const successes = acceptResults.filter((r) => r.status === 200);
    const conflicts = acceptResults.filter((r) => r.status === 409);
    assert.equal(successes.length, 1, 'Exactly one concurrent accept must succeed');
    assert.equal(conflicts.length, 9, 'All other 9 concurrent accepts must return 409');
  });

  it('guarantees zero double assignment and zero capacity violations under parallel dispatch burst', async () => {
    const actors = await createEvalActors({
      riders: 12,
      restaurants: 2,
      customers: 10,
      near: { lat: 12.88, lng: 77.6 },
      rider_capacity: 1,
    });

    // Fire 12 orders simultaneously
    const orderIds = await Promise.all(
      Array.from({ length: 12 }, async (_, idx) => {
        const cust = actors.customers[idx % actors.customers.length];
        const rest = actors.restaurants[idx % actors.restaurants.length];
        const created = await api('/api/orders', {
          method: 'POST',
          token: cust.token,
          headers: { 'Idempotency-Key': `burst-${idx}` },
          body: {
            restaurant_id: rest.id,
            items: [{ name: 'Combo', quantity: 1, unit_price: 150 }],
            dropoff: { lat: 12.89 + idx * 0.001, lng: 77.61 + idx * 0.001 },
          },
        });
        assert.equal(created.status, 201);
        const orderId = created.json.id as string;
        await payOrder(orderId, 150);
        await api(`/api/orders/${orderId}/status`, {
          method: 'POST',
          token: rest.token,
          body: { status: 'READY' },
        });
        return orderId;
      })
    );

    // Every rider polls offers and accepts greedily in parallel
    const assignedOrders = new Map<string, string>();
    const deadline = Date.now() + 8000;
    while (assignedOrders.size < orderIds.length && Date.now() < deadline) {
      await Promise.all(
        actors.riders.map(async (r) => {
          const offersRes = await api(`/api/riders/${r.id}/offers`, { token: r.token });
          for (const offer of offersRes.json.offers) {
            const acc = await api(`/api/riders/${r.id}/offers/${offer.offer_id}/accept`, {
              method: 'POST',
              token: r.token,
            });
            if (acc.status === 200) {
              assert.ok(!assignedOrders.has(offer.order_id), 'DOUBLE ASSIGNMENT DETECTED!');
              assignedOrders.set(offer.order_id, r.id);
            }
          }
        })
      );
      await sleep(80);
    }

    assert.equal(assignedOrders.size, orderIds.length, 'All 12 orders should be assigned');

    // Verify DB invariant: zero riders exceed capacity
    const overCap = await ctx.db.query(
      `SELECT id FROM riders WHERE active_load > capacity`
    );
    assert.equal(overCap.rowCount, 0);

    // Verify no rider received > 1 order (capacity=1)
    const riderCounts = new Map<string, number>();
    for (const riderId of assignedOrders.values()) {
      riderCounts.set(riderId, (riderCounts.get(riderId) ?? 0) + 1);
    }
    for (const count of riderCounts.values()) {
      assert.ok(count <= 1, `Rider exceeded capacity=1 with ${count} orders`);
    }
  });

  it('supports Bonus batching (2 compatible orders to 1 rider with capacity 2)', async () => {
    const actors = await createEvalActors({
      riders: 1,
      restaurants: 1,
      customers: 2,
      near: { lat: 12.75, lng: 77.5 },
      rider_capacity: 2,
    });
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];

    // Order 1
    const o1 = await api('/api/orders', {
      method: 'POST',
      token: actors.customers[0].token,
      headers: { 'Idempotency-Key': 'batch-order-1' },
      body: {
        restaurant_id: rest.id,
        items: [{ name: 'Pizza', quantity: 1, unit_price: 400 }],
        dropoff: { lat: 12.755, lng: 77.505 },
      },
    });
    await payOrder(o1.json.id, 400);
    await api(`/api/orders/${o1.json.id}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'READY' },
    });

    const off1 = await waitFor(async () => {
      const r = await api(`/api/riders/${rider.id}/offers`, { token: rider.token });
      return r.json.offers.find((o: any) => o.order_id === o1.json.id) ?? null;
    });
    const acc1 = await api(`/api/riders/${rider.id}/offers/${off1.offer_id}/accept`, {
      method: 'POST',
      token: rider.token,
    });
    assert.equal(acc1.status, 200);
    assert.equal(acc1.json.active_load, 1);

    // Order 2 (same restaurant, nearby dropoff -> compatible batch!)
    const o2 = await api('/api/orders', {
      method: 'POST',
      token: actors.customers[1].token,
      headers: { 'Idempotency-Key': 'batch-order-2' },
      body: {
        restaurant_id: rest.id,
        items: [{ name: 'Pasta', quantity: 1, unit_price: 300 }],
        dropoff: { lat: 12.757, lng: 77.506 },
      },
    });
    await payOrder(o2.json.id, 300);
    await api(`/api/orders/${o2.json.id}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'READY' },
    });

    const off2 = await waitFor(async () => {
      const r = await api(`/api/riders/${rider.id}/offers`, { token: rider.token });
      return r.json.offers.find((o: any) => o.order_id === o2.json.id) ?? null;
    });
    assert.equal(off2.batch_with_order_id, o1.json.id);

    const acc2 = await api(`/api/riders/${rider.id}/offers/${off2.offer_id}/accept`, {
      method: 'POST',
      token: rider.token,
    });
    assert.equal(acc2.status, 200);
    assert.equal(acc2.json.active_load, 2);
    assert.ok(acc2.json.batch_id, 'Batched order must receive a shared batch_id');

    // Both orders share the exact same batch_id
    const check1 = await api(`/api/orders/${o1.json.id}`, { token: actors.customers[0].token });
    const check2 = await api(`/api/orders/${o2.json.id}`, { token: actors.customers[1].token });
    assert.equal(check1.json.batch_id, check2.json.batch_id);

    // Deliver order 1 -> rider load drops from 2 back to 1
    const p1 = await api(`/api/orders/${o1.json.id}/status`, {
      method: 'POST',
      token: rider.token,
      body: { status: 'PICKED_UP' },
    });
    assert.equal(p1.status, 200);
    const d1 = await api(`/api/orders/${o1.json.id}/status`, {
      method: 'POST',
      token: rider.token,
      body: { status: 'DELIVERED' },
    });
    assert.equal(d1.status, 200);

    const riderAfter = await api(`/api/riders/${rider.id}`, { token: rider.token });
    assert.equal(riderAfter.json.active_load, 1);
  });

  it('streams real-time SSE tracking events and updated ETA (M5) and grounded AI support (M7)', async () => {
    const actors = await createEvalActors({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 12.65, lng: 77.45 },
      rider_capacity: 2,
    });
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const customer = actors.customers[0];

    const created = await api('/api/orders', {
      method: 'POST',
      token: customer.token,
      headers: { 'Idempotency-Key': 'track-support-1' },
      body: {
        restaurant_id: rest.id,
        items: [{ name: 'Burger', quantity: 2, unit_price: 200 }],
        dropoff: { lat: 12.67, lng: 77.47 },
      },
    });
    const orderId = created.json.id as string;
    await payOrder(orderId, 400);
    await api(`/api/orders/${orderId}/status`, {
      method: 'POST',
      token: rest.token,
      body: { status: 'READY' },
    });

    const offer = await waitFor(async () => {
      const r = await api(`/api/riders/${rider.id}/offers`, { token: rider.token });
      return r.json.offers[0] ?? null;
    });
    await api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
      method: 'POST',
      token: rider.token,
    });

    // Open SSE tracking stream using ?token= query parameter
    const controller = new AbortController();
    const sseResp = await fetch(`${baseUrl}/api/orders/${orderId}/track?token=${encodeURIComponent(customer.token)}`, {
      signal: controller.signal,
    });
    assert.equal(sseResp.status, 200);
    assert.ok(sseResp.headers.get('content-type')?.includes('text/event-stream'));

    const reader = sseResp.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = '';

    // Push a rider location update after stream starts
    await sleep(100);
    await api(`/api/riders/${rider.id}/location`, {
      method: 'POST',
      token: rider.token,
      body: { lat: 12.658, lng: 77.458, heading: 45, speed_mps: 9.0 },
    });

    const readDeadline = Date.now() + 2000;
    while (Date.now() < readDeadline && !sseBuffer.includes('event: rider.location')) {
      const chunk = await Promise.race([
        reader.read(),
        sleep(300).then(() => ({ done: false, value: undefined })),
      ]);
      if (chunk.value) sseBuffer += decoder.decode(chunk.value, { stream: true });
    }
    controller.abort();

    assert.ok(sseBuffer.includes('event: snapshot'), 'SSE must send initial snapshot');
    assert.ok(sseBuffer.includes('event: rider.location'), 'SSE must stream rider.location updates');
    assert.ok(sseBuffer.includes('eta_seconds'), 'SSE location event must include updated ETA');

    // M7: AI Support answers grounded in real tool calls, never inventing status
    const support = await api('/api/support/ask', {
      method: 'POST',
      token: customer.token,
      body: { order_id: orderId, question: 'Where is my order and why is it taking time?' },
    });
    assert.equal(support.status, 200);
    assert.equal(support.json.grounded_status, 'READY');
    assert.ok(support.json.answer.includes('READY'));
    assert.ok(support.json.delay_reason);
    assert.ok(Array.isArray(support.json.tool_calls) && support.json.tool_calls.length >= 3);
  });

  it('enforces Bonus rate limiting (429 RATE_LIMITED)', async () => {
    const actors = await createEvalActors({ riders: 1, restaurants: 0, customers: 1 });
    // Create a dedicated server with tight support rate limit to verify 429 deterministically
    const tightConfig = loadConfig({
      port: 0,
      sqlitePath: ':memory:',
      paymentWebhookSecret: TEST_WEBHOOK_SECRET,
      enableEvalHooks: true,
      enableRateLimit: true,
      rateLimitWindowMs: 60000,
      rateLimitSupportMax: 2,
    });
    const tightCtx = await createAppContext(tightConfig);
    const tightServer = await new Promise<http.Server>((resolve) => {
      const s = tightCtx.app.listen(0, () => resolve(s));
    });
    try {
      const addr = tightServer.address() as { port: number };
      const url = `http://127.0.0.1:${addr.port}`;
      const evalRes = await fetch(`${url}/api/eval/actors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ customers: 1 }),
      });
      const { customers } = (await evalRes.json()) as { customers: Array<{ token: string }> };
      const token = customers[0].token;

      const ask = () =>
        fetch(`${url}/api/support/ask`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ order_id: 'ord_missing0000000', question: 'where?' }),
        });

      const r1 = await ask();
      const r2 = await ask();
      const r3 = await ask();
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      assert.equal(r3.status, 429);
      const errBody = (await r3.json()) as { error: { code: string } };
      assert.equal(errBody.error.code, 'RATE_LIMITED');
      assert.ok(actors.customers.length === 1);
    } finally {
      await new Promise<void>((resolve) => tightServer.close(() => resolve()));
      await tightCtx.shutdown();
    }
  });
});
