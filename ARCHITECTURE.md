# Tomato Live — Architecture & Design

This document explains the system architecture, data model, concurrency guarantees, scaling design, and trade-offs behind **Tomato Live**.

---

## 1. High-Level System Architecture

```mermaid
flowchart LR
    Customer["Customer Client"]
    Restaurant["Restaurant App"]
    Rider["Rider App (5s GPS pings)"]
    Payment["Payment Provider"]
    Ops["Ops / Admin"]

    subgraph API["Tomato Live Node.js / Express Service"]
        Auth["Auth & RBAC + Rate Limiter"]
        Orders["Order Service (FSM + Idempotency)"]
        Payments["Payment Webhook (HMAC + Dedup)"]
        Riders["Rider Location Service"]
        Tracking["SSE Tracking Gateway"]
        Support["AI Support (Tool Calling)"]
        Worker["Async Dispatch Worker + Surge + Batching"]
    end

    subgraph Storage["Durable & Fast Stores"]
        DB[("PostgreSQL / SQLite Fallback")]
        GEO[("Redis GEO + Heartbeats / Spatial Grid")]
        Queue[("Redis ZSET Delayed Queue / Memory Queue")]
        PubSub[("Redis Pub/Sub / EventEmitter")]
    end

    Customer --> Auth
    Restaurant --> Auth
    Rider --> Auth
    Ops --> Auth
    Payment --> Payments

    Auth --> Orders
    Auth --> Riders
    Auth --> Tracking
    Auth --> Support

    Orders -->|"COMMIT READY"| DB
    Orders -->|"Enqueue DISPATCH_ORDER"| Queue
    Payments -->|"Verify HMAC & Idempotent TX"| DB
    Payments -->|"status.updated"| PubSub

    Riders -->|"Hot path O(log N)"| GEO
    Riders -->|"Write-behind flush (10s)"| DB
    Riders -->|"rider.location + ETA"| PubSub

    Queue -->|"Atomic Lua ZRANGEBYSCORE + ZREM"| Worker
    Worker -->|"GEOSEARCH nearby"| GEO
    Worker -->|"TX: create offer / atomic accept"| DB
    Worker -->|"Schedule 30s OFFER_TIMEOUT"| Queue
    Worker -->|"rider.assigned / order.batched"| PubSub

    PubSub --> Tracking
    Tracking -->|"text/event-stream"| Customer
    Support --> DB
    Support --> GEO
```

### Key Architectural Boundary
**Dispatch never runs inside the HTTP request.** When a restaurant calls `POST /api/orders/:id/status` with `{"status": "READY"}`:
1. The order row is transitioned and committed in PostgreSQL/SQLite.
2. A `DISPATCH_ORDER` job is enqueued to the delayed queue (`dispatchQueue`).
3. HTTP returns `200` immediately.
4. The background `DispatchWorker` claims the job, queries nearby online riders, scores candidates (distance + surge + batch compatibility), writes a single `PENDING` offer, and schedules a delayed `OFFER_TIMEOUT` job 30 seconds later.

---

## 2. Data Model

```mermaid
erDiagram
    USERS ||--o{ RESTAURANTS : owns
    USERS ||--o{ ORDERS : places
    RESTAURANTS ||--o{ ORDERS : prepares
    RIDERS ||--o{ ORDERS : delivers
    ORDERS ||--o{ DISPATCH_OFFERS : receives
    RIDERS ||--o{ DISPATCH_OFFERS : offered
    USERS ||--o{ IDEMPOTENCY_KEYS : scopes
    ORDERS ||--o{ IDEMPOTENCY_KEYS : created_by

    ORDERS {
        text id PK
        text customer_id FK
        text restaurant_id FK
        text rider_id FK
        text batch_id
        text status
        text payment_status
        double total
        double surge_multiplier
        double pickup_lat
        double pickup_lng
        double dropoff_lat
        double dropoff_lng
        int eta_seconds
        text delay_reason
        timestamptz ready_at
        timestamptz assigned_at
        timestamptz delivered_at
    }

    RIDERS {
        text id PK
        int capacity
        int active_load
        boolean is_online
        double lat
        double lng
        timestamptz last_seen_at
    }

    DISPATCH_OFFERS {
        text id PK
        text order_id FK
        text rider_id FK
        text batch_with_order_id
        text status
        double distance_km
        double score
        int attempt
        timestamptz expires_at
    }

    WEBHOOK_EVENTS {
        text event_id PK
        text event_type
        text order_id
        text payload_hash
        timestamptz processed_at
    }
```

### Redis Key Layout (Production Mode)

| Key | Type | Purpose |
| --- | --- | --- |
| `tomato:riders:geo` | `GEO` (Sorted Set) | Active online riders (`GEOADD` on ping, `GEOSEARCH BYRADIUS ASC` on dispatch) |
| `tomato:riders:heartbeats` | `ZSET` | Score = last ping unix ms; swept every 5s to evict riders silent > 60s |
| `tomato:riders:meta:<riderId>` | `HASH` | `lat`, `lng`, `heading`, `speed_mps`, `timestamp_ms` (TTL = `2 × offline_threshold`) |
| `tomato:dispatch:jobs` | `ZSET` | Delayed dispatch & timeout jobs; score = `runAtMs`, claimed atomically via Lua |
| `tomato:track:<orderId>` | `Pub/Sub` | Live order status, assignment, batching, and ETA broadcast to SSE subscribers |
| `tomato:rl:<bucket>:<id>` | `STRING` | Fixed-window rate limiter counters with `PEXPIRE` |

---

## 3. Critical Concurrency & Walkthrough Deep-Dive

### A. How do we prevent double assignment and over-capacity?

Defense in depth across **three layers**:

1. **Single active offer per order (Database index):**
   ```sql
   CREATE UNIQUE INDEX idx_offers_one_pending_per_order
     ON dispatch_offers(order_id) WHERE status = 'PENDING';
   ```
   Even if two workers race to dispatch the same order simultaneously, Postgres/SQLite rejects the second insert with a unique-constraint violation.

2. **Consistent lock ordering inside one atomic transaction:**
   In `DispatchWorker.acceptOffer`, locks are acquired in strict global order: `offer → order → rider` (`SELECT ... FOR UPDATE` on Postgres; serialized `BEGIN IMMEDIATE` on SQLite). Consistent lock ordering eliminates deadlocks under high parallel contention.

3. **Conditional atomic `UPDATE` guards + DB `CHECK` constraint:**
   - Order guard:
     ```sql
     UPDATE orders
     SET rider_id = $1, batch_id = $2, assigned_at = $3, updated_at = $3
     WHERE id = $4 AND rider_id IS NULL AND status = 'READY';
     ```
     If `rowCount === 0`, transaction rolls back with `409 ORDER_ALREADY_ASSIGNED`.
   - Rider capacity guard:
     ```sql
     UPDATE riders
     SET active_load = active_load + 1, updated_at = $1
     WHERE id = $2 AND active_load < capacity;
     ```
     Plus schema-level `CHECK (active_load >= 0 AND active_load <= capacity)`. If `rowCount === 0`, transaction rolls back with `409 RIDER_AT_CAPACITY`.

### B. What happens when a rider accepts after the 30-second timeout?

Two mechanisms protect correctness even if the delayed timeout worker runs a few hundred milliseconds late:

1. **Inline deadline check inside `acceptOffer`:** Before assigning the order, the transaction compares `offer.expires_at <= now`. If expired, it atomically sets `status = 'EXPIRED'`, commits the expiration, enqueues a fresh `DISPATCH_ORDER` excluding that rider, and returns **`409 OFFER_EXPIRED`**.
2. **Scheduled `OFFER_TIMEOUT` job:** After 30 seconds, the delayed queue fires `handleOfferTimeout`, which executes:
   ```sql
   UPDATE dispatch_offers
   SET status = 'EXPIRED', responded_at = $1
   WHERE id = $2 AND status = 'PENDING' AND expires_at <= $3;
   ```
   - If the rider accepted at `t = 29.8s`, `status` is already `'ACCEPTED'`, so `rowCount === 0` (safe no-op).
   - If the rider stayed silent, `rowCount === 1`, and the worker immediately enqueues the next `DISPATCH_ORDER` with that rider added to `excludedRiderIds`.

### C. How do high-frequency (5-second) location writes scale?

At 50,000 orders/day with ~1,000 active riders pinging every 5s, that is ~200 writes/sec (peak ~1,000+/sec across a large city):

1. **Hot path skips the relational DB:** Every ping executes a single pipelined Redis round-trip (`GEOADD` + `ZADD` heartbeat + `HSET` metadata + `EXPIRE`), avoiding row bloat and WAL pressure in Postgres.
2. **Write-behind DB flushing:** `RiderService` buffers dirty rider coordinates in a `Map<riderId, LocationSnapshot>` (automatically deduplicating multiple pings from the same rider) and flushes the latest snapshot to Postgres in one batched transaction every `LOCATION_DB_FLUSH_INTERVAL_MS` (default 10s).
3. **Read-time + sweep-time offline detection:** A 5s background sweeper removes silent riders (>60s) from `tomato:riders:geo` and flips `is_online = false` in DB. `findNearby` also checks `timestamp_ms >= now - 60s` so stale riders never receive offers between sweeps.
4. **In-memory fallback:** When `REDIS_URL` is absent, a 0.01° (~1.1 km) spatial hash grid avoids scanning all riders for nearby queries.

---

## 4. Bonus Features Design

### Batching (2 orders on one route)
When a rider has `capacity >= 2` and `active_load === 1`, the dispatcher checks `areOrdersBatchCompatible(...)`:
- Pickup distance between restaurants `<= BATCH_MAX_PICKUP_DIST_KM` (default `1.5 km`)
- Dropoff distance between customers `<= BATCH_MAX_DROPOFF_DIST_KM` (default `3.0 km`)
- Total detour `<= 1.25 × maxDropoffDistKm`

If accepted, both orders share a `batch_id`, both customers receive live GPS/ETA updates on every rider ping, and `order.batched` is emitted on SSE.

### Surge-Aware Assignment
`SurgeService` computes `ratio = unassigned_demand_orders / max(1, available_rider_capacity)` in a 5 km zone (`1.0x` to `2.0x`). Under active surge:
- Dispatch expands its search radius faster (`1.5×base → max`) instead of waiting through narrow rings.
- Compatible route-batching detour weight is relaxed (`0.75 → 0.35`) to clear backlog faster.
- Idle multi-capacity riders receive a slight priority bonus (`-0.25`).
- ETA incorporates a modest urban congestion factor.

### Rate Limiting
Fixed-window rate limiting runs on Redis (shared across horizontal replicas) or in-memory fallback with separate tiers (`auth: 30/min`, `support: 30/min`, `api: 300/min`, `location: 1200/min`). Payment webhooks are exempt so provider bursts are never dropped.

---

## 5. Payment Webhook Security

1. **Exact raw body capture:** `express.json({ verify })` saves the unparsed byte `Buffer` so signature verification never breaks on whitespace or key reordering.
2. **Constant-time HMAC-SHA256 verification:** `crypto.timingSafeEqual` compares `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<rawBody>")` against `v1`.
3. **Replay protection:** Timestamps outside `±300s` (`WEBHOOK_TOLERANCE_SECONDS`) are rejected with `401 PAYMENT_TIMESTAMP_EXPIRED`.
4. **Idempotent processing:** `webhook_events.event_id` has a `PRIMARY KEY` constraint so duplicate deliveries safely return `200 { received: true, duplicate: true }` without double-mutating orders.
5. **Amount & state guard:** Rejects mismatched `data.amount` (`400`) and blocks restaurant `PLACED → ACCEPTED` (`402 PAYMENT_REQUIRED`) until `payment_status === 'PAID'`.

---

## 6. Grounded AI Support (M7)

`POST /api/support/ask` runs a tool-calling loop over live operational data:
- `get_order_status`
- `get_rider_and_eta`
- `get_dispatch_offers`
- `classify_delay_reason`

When `GEMINI_API_KEY` or `OPENAI_API_KEY` is configured, the LLM invokes these tools with strict grounding instructions (`temperature: 0.1`) and never invents a status or ETA. If no LLM key is set (or an upstream API fails/times out), a deterministic tool-calling engine produces the same strictly grounded answer and delay classification.

---

## 7. Trade-Offs & Scaling Path

| Choice | Why chosen | Trade-off & Next Step at 10x Scale (500k orders/day) |
| --- | --- | --- |
| Single modular deployable | Fast, clean, zero network hops between API & worker | Split `DispatchWorker` and `TrackingGateway` into independently autoscaled deployments |
| Redis ZSET + Lua queue | Atomic delayed jobs with zero extra broker (no RabbitMQ/Kafka) | Move to BullMQ/Redis Streams with consumer groups + dead-letter queue for replayability |
| Write-behind location buffer | Slashes Postgres writes by ~80–90% | For full historical breadcrumb replay, stream pings to TimescaleDB / ClickHouse |
| Dual-mode Postgres/SQLite | Instant local testing + production durability | Require Postgres + PgBouncer + read replicas in production multi-instance clusters |
| Haversine × 1.28 road factor | Zero external map API cost or rate-limit risk | Replace with OSRM/Mapbox matrix API cached per geohash pair for street-level ETAs |
