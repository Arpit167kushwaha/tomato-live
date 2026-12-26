# Tomato Live — Order Dispatch & Live Tracking Backend

Production-style backend for **Tomato Live** (50,000 orders/day city scale): async queue-driven rider dispatch, race-safe offer acceptance, high-frequency rider GPS ingestion with 60-second offline detection, live Server-Sent Events (SSE) tracking with dynamic ETA, HMAC-SHA256 payment webhook verification, and grounded AI support with tool calling.

- **Interactive OpenAPI Docs:** `GET /docs` (raw spec at `GET /openapi.json`)
- **Health Check:** `GET /health`
- **Architecture Deep-Dive:** See [ARCHITECTURE.md](./ARCHITECTURE.md)

---

## Feature Status

| Requirement | Status | Implementation |
| --- | --- | --- |
| **M1** Auth, roles, validation, consistent errors | ✅ Complete | JWT (`customer`, `restaurant`, `rider`, `admin`), Zod validation, unified `{ error: { code, message, details, requestId } }` format |
| **M2** Order state machine + idempotent create | ✅ Complete | Strict `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` + cancellation rules, `Idempotency-Key` scoped by `(user_id, key)` + payload hash |
| **M3** Rider locations + 60s offline detection | ✅ Complete | Redis `GEOADD`/`GEOSEARCH` + heartbeat sorted set (in-memory spatial grid fallback), 5s background sweeper + read-time freshness check |
| **M4** Async dispatch + 30s timeout + concurrency safety | ✅ Complete | Queue-driven worker (never inline in HTTP), partial unique index (1 `PENDING` offer/order), atomic `offer → order → rider` transaction, strict `expires_at` check |
| **M5** Live tracking + dynamic ETA | ✅ Complete | SSE at `GET /api/orders/:id/track` (Bearer header or `?token=`), Redis Pub/Sub fan-out, Haversine × road-winding ETA updated per ping |
| **M6** Signed payment webhook + idempotency | ✅ Complete | `POST /api/payments/webhook`, raw-body HMAC-SHA256 (`timingSafeEqual`), 5-min replay window, `webhook_events` unique dedup, `402` guard before payment |
| **M7** Grounded AI support + delay classification | ✅ Complete | `POST /api/support/ask` with real tool calls (`get_order_status`, `get_rider_and_eta`, `get_dispatch_offers`, `classify_delay_reason`); supports Gemini / OpenAI with deterministic zero-hallucination fallback |
| **G1** Integration tests for dispatch races | ✅ Complete | `tests/integration.test.ts` (auth, FSM, idempotency, webhook forgery/replay, offline sweep, 10x concurrent accept race, 12-order burst, timeout, batching, SSE, AI support, rate limit) |
| **G2** Load simulator (200 orders, 100 riders) | ✅ Complete | `scripts/simulator.ts` (`npm run simulate`) |
| **Bonus 1** Batching 2 orders on one route | ✅ Complete | Route-compatibility check (pickup proximity, dropoff proximity, bounded detour), shared `batch_id`, atomic `active_load < capacity` |
| **Bonus 2** Surge-aware assignment | ✅ Complete | Zone demand/supply ratio calculator (`SurgeService`), dynamic radius expansion & batch preference under surge |
| **Bonus 3** Rate limiting | ✅ Complete | Tiered fixed-window limiter (Redis-backed or in-memory) with `X-RateLimit-*` & `Retry-After` headers, returning `429 RATE_LIMITED` |

---

## Tech Stack (Dual-Mode)

- **Runtime:** Node.js `>=22.13`, TypeScript, Express 4, Zod
- **Database:** PostgreSQL (`pg`) when `DATABASE_URL` is set — **zero-setup SQLite (`node:sqlite`) fallback** for local tests
- **GEO / Queue / PubSub / Rate Limit:** Redis (`ioredis`) when `REDIS_URL` is set — **zero-setup in-memory spatial grid, delayed queue, and EventEmitter fallback** when unset
- **Docs:** OpenAPI 3.0 served via Swagger UI at `/docs`

---

## Local Setup

```bash
# 1. Install dependencies
npm install

# 2. Configure environment
cp .env.example .env
# Edit .env and set JWT_SECRET and PAYMENT_WEBHOOK_SECRET

# 3. Run in development mode (zero external services needed!)
npm run dev
```

Or run the full **Postgres + Redis + API** stack with Docker Compose:

```bash
PAYMENT_WEBHOOK_SECRET=your_local_secret docker compose up --build
```

---

## Running Tests & Simulator

```bash
# Typecheck
npm run typecheck

# Production build
npm run build

# G1: Integration & concurrency race test suite
npm test

# G2: Simulator (200 orders, 100 moving riders)
ENABLE_EVAL_HOOKS=true PAYMENT_WEBHOOK_SECRET=your_local_secret npm run dev
# In another terminal:
npm run simulate -- --url http://localhost:3000 --orders 200 --riders 100 --secret your_local_secret
```

---

## Environment Variables (`.env.example`)

| Variable | Description |
| --- | --- |
| `PORT` | HTTP port (default `3000`) |
| `JWT_SECRET` | Secret for signing/verifying JWT tokens (required in production) |
| `DATABASE_URL` | Optional PostgreSQL URL (e.g., Neon). Unset → built-in SQLite |
| `SQLITE_PATH` | Path for SQLite file when `DATABASE_URL` is unset (default `./tomato.sqlite`) |
| `REDIS_URL` | Optional Redis URL (e.g., Upstash `rediss://...`). Unset → in-memory adapters |
| `PAYMENT_WEBHOOK_SECRET` | HMAC-SHA256 secret used to verify `X-Signature` on `POST /api/payments/webhook` |
| `WEBHOOK_TOLERANCE_SECONDS` | Replay window tolerance (default `300` seconds) |
| `ENABLE_EVAL_HOOKS` | Enables `POST /api/eval/actors` when `true` |
| `OFFER_TTL_SECONDS` | Offer acceptance timeout before cascading to next rider (default `30`) |
| `RIDER_OFFLINE_SECONDS` | Silence threshold before marking rider offline (default `60`) |
| `ENABLE_BATCHING` | Enables 2-order route batching (default `true`) |
| `ENABLE_SURGE` | Enables surge-aware dispatch scoring (default `true`) |
| `ENABLE_RATE_LIMIT` | Enables tiered rate limiting (default `true`) |
| `GEMINI_API_KEY` / `OPENAI_API_KEY` | Optional LLM keys for M7 tool-calling (falls back to deterministic tool engine if unset) |

> **Security Note:** No secrets are hardcoded in the repository or committed to git history. Configure `PAYMENT_WEBHOOK_SECRET` and `JWT_SECRET` as deployment environment variables.

---

## Key API Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `GET` | `/docs` | Public | Swagger UI OpenAPI docs |
| `GET` | `/health` | Public | Service & adapter health |
| `POST` | `/api/auth/register` | Public | Register `customer`, `restaurant`, or `rider` |
| `POST` | `/api/auth/login` | Public | Login and receive JWT |
| `GET` | `/api/auth/me` | JWT | Current user profile |
| `POST` | `/api/orders` | `customer`, `admin` | Create order (requires `Idempotency-Key` header) |
| `GET` | `/api/orders/:id` | Owner/Assigned/Admin | Fetch order JSON (`id`, `status`, `total`, ETA, rider location) |
| `POST` | `/api/orders/:id/status` | Role-checked | Legal state transitions; `READY` enqueues async dispatch |
| `GET` | `/api/orders/:id/track` | Owner/Assigned/Admin | Live SSE stream (`Bearer` header or `?token=<jwt>`) |
| `POST` | `/api/riders/:id/location` | `rider`, `admin` | Ingest GPS ping every 5s |
| `GET` | `/api/riders/:id/offers` | `rider`, `admin` | Returns `{ offers: [{ offer_id, order_id, ... }] }` |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | `rider`, `admin` | Atomically accept offer |
| `POST` | `/api/riders/:id/offers/:offerId/reject` | `rider`, `admin` | Reject offer & trigger immediate re-dispatch |
| `GET` | `/api/riders/nearby` | `restaurant`, `admin` | Nearest online riders within radius |
| `POST` | `/api/payments/webhook` | HMAC `X-Signature` | Process `payment.succeeded` / `payment.failed` idempotently |
| `POST` | `/api/support/ask` | JWT | Grounded AI support answering from live tool calls |
| `GET` | `/api/ops/metrics` | `admin` | Live order/rider/queue/surge/capacity metrics |
| `GET` | `/api/ops/delays` | `admin` | Ops delay reason breakdown |
| `POST` | `/api/eval/actors` | Eval flag | Provision test riders/restaurants/customers with JWTs |

### Test Logins (when using Eval Hook or Auth)

With `ENABLE_EVAL_HOOKS=true`, automated tests or manual explorers can instantly mint actors:

```bash
curl -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":3,"restaurants":1,"customers":1,"near":{"lat":12.9716,"lng":77.5946},"rider_capacity":2}'
```

To bootstrap an admin account on startup, set `SEED_ADMIN_EMAIL` and `SEED_ADMIN_PASSWORD` in your deployment environment (and log in via `POST /api/auth/login`).

---

## Free-Tier Deployment Guide (Stays up until Jan 31)

1. **PostgreSQL (Free):** Create a database on [Neon](https://neon.tech) and copy `DATABASE_URL`.
2. **Redis (Free):** Create a Redis instance on [Upstash](https://upstash.com) and copy `REDIS_URL` (`rediss://...`).
3. **API Service (Free):** Push this repo to a **public** GitHub repository and deploy via `render.yaml` (or Docker Web Service) on [Render](https://render.com).
4. Set environment variables on Render:
   - `ENABLE_EVAL_HOOKS=true`
   - `PAYMENT_WEBHOOK_SECRET` (set to the evaluation webhook secret)
   - `DATABASE_URL` (Neon URL)
   - `REDIS_URL` (Upstash URL)
   - `GEMINI_API_KEY` (optional)
5. Verify in an incognito window: `<live-url>/docs`, `<live-url>/health`.

---

## AI Usage Log

This project was built solo with AI coding assistance (Antigravity) during Round 2:
- Used AI to scaffold TypeScript modules, OpenAPI 3.0 spec, Docker/Render deployment configs, and comprehensive integration race tests.
- Designed and reviewed the core concurrency invariants directly: dual-mode Postgres/SQLite transactions, consistent `offer → order → rider` lock ordering, partial unique index for single active offer, raw-body HMAC verification with replay window, write-behind location buffering, route-compatible 2-order batching, surge-aware dispatch scoring, and grounded tool-calling support.
- Verified all requirements end-to-end with `npm run typecheck`, `npm run build`, `npm test`, and `npm run simulate`.
