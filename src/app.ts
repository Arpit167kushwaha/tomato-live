import cors from 'cors';
import express, { Express, Request, Response } from 'express';
import Redis from 'ioredis';
import swaggerUi from 'swagger-ui-express';
import { AppConfig } from './config';
import { openApiSpec } from './docs/openapi';
import { DbAdapter, createDbAdapter } from './infra/db';
import { InMemoryLocationStore, LocationStore, RedisLocationStore } from './infra/geo/locationStore';
import { EventBus, InMemoryEventBus, RedisEventBus } from './infra/pubsub/eventBus';
import { DispatchQueue, InMemoryDispatchQueue, RedisDispatchQueue } from './infra/queue/dispatchQueue';
import { createRedisClient } from './infra/redis';
import { createAuthMiddleware } from './middleware/auth';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { createRateLimiter } from './middleware/rateLimit';
import { requestIdMiddleware } from './middleware/requestId';
import { createAuthRouter } from './modules/auth/authRoutes';
import { DispatchWorker } from './modules/dispatch/dispatchWorker';
import { SurgeService } from './modules/dispatch/surgeService';
import { createEvalRouter } from './modules/eval/evalRoutes';
import { createOpsRouter } from './modules/ops/opsRoutes';
import { createOrderRouter } from './modules/orders/orderRoutes';
import { OrderService } from './modules/orders/orderService';
import { createPaymentRouter } from './modules/payments/paymentRoutes';
import { PaymentService } from './modules/payments/paymentService';
import { createRiderRouter } from './modules/riders/riderRoutes';
import { RiderService } from './modules/riders/riderService';
import { createSupportRouter } from './modules/support/supportRoutes';
import { SupportService } from './modules/support/supportService';
import { createTrackingRouter } from './modules/tracking/trackingRoutes';
import { generateId, hashPassword } from './utils/crypto';

export interface AppContext {
  app: Express;
  config: AppConfig;
  db: DbAdapter;
  locationStore: LocationStore;
  dispatchQueue: DispatchQueue;
  eventBus: EventBus;
  riderService: RiderService;
  dispatchWorker: DispatchWorker;
  orderService: OrderService;
  paymentService: PaymentService;
  surgeService: SurgeService;
  supportService: SupportService;
  shutdown: () => Promise<void>;
}

async function seedDefaultAdminIfNeeded(db: DbAdapter): Promise<void> {
  const email = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD;
  if (!email || !password) return;

  const existing = await db.query(`SELECT id FROM users WHERE email = $1`, [email]);
  if (existing.rowCount > 0) return;

  await db.query(
    `INSERT INTO users (id, email, name, role, password_hash, created_at)
     VALUES ($1, $2, 'Tomato Admin', 'admin', $3, $4)`,
    [generateId('adm'), email, hashPassword(password), new Date().toISOString()]
  );
}

export async function createAppContext(config: AppConfig): Promise<AppContext> {
  const db = await createDbAdapter(config);
  await seedDefaultAdminIfNeeded(db);

  let rateLimitRedis: Redis | null = null;
  let locationStore: LocationStore;
  let dispatchQueue: DispatchQueue;
  let eventBus: EventBus;

  if (config.redisUrl) {
    const geoRedis = createRedisClient(config.redisUrl, 'geo');
    const queueRedis = createRedisClient(config.redisUrl, 'queue');
    const pubRedis = createRedisClient(config.redisUrl, 'pub');
    const subRedis = createRedisClient(config.redisUrl, 'sub');
    rateLimitRedis = createRedisClient(config.redisUrl, 'ratelimit');

    locationStore = new RedisLocationStore(geoRedis);
    dispatchQueue = new RedisDispatchQueue(queueRedis);
    eventBus = new RedisEventBus(pubRedis, subRedis);
  } else {
    locationStore = new InMemoryLocationStore();
    dispatchQueue = new InMemoryDispatchQueue();
    eventBus = new InMemoryEventBus();
  }

  const surgeService = new SurgeService(db, locationStore, config);
  const riderService = new RiderService(db, locationStore, eventBus, config);
  const dispatchWorker = new DispatchWorker(
    db,
    locationStore,
    dispatchQueue,
    eventBus,
    surgeService,
    config
  );
  const orderService = new OrderService(db, locationStore, dispatchQueue, eventBus, (loc) =>
    surgeService.getSurgeMultiplier(loc)
  );
  const paymentService = new PaymentService(db, eventBus, config);
  const supportCtx = { db, orderService, locationStore, surgeService, config };
  const supportService = new SupportService(supportCtx);

  riderService.startBackgroundJobs();
  dispatchWorker.start();

  const app = express();
  app.set('trust proxy', 1);
  app.use(cors());
  app.use(requestIdMiddleware);

  // Capture exact raw bytes for HMAC-SHA256 webhook signature verification.
  app.use(
    express.json({
      limit: '1mb',
      verify: (req: Request, _res: Response, buf: Buffer) => {
        req.rawBody = Buffer.from(buf);
      },
    })
  );

  const { requireAuth, requireRoles } = createAuthMiddleware(config.jwtSecret);

  const authRateLimiter = createRateLimiter({
    enabled: config.enableRateLimit,
    windowMs: config.rateLimitWindowMs,
    max: config.rateLimitAuthMax,
    bucket: 'auth',
    redis: rateLimitRedis,
  });

  const apiRateLimiter = createRateLimiter({
    enabled: config.enableRateLimit,
    windowMs: config.rateLimitWindowMs,
    max: config.rateLimitApiMax,
    bucket: 'api',
    redis: rateLimitRedis,
  });

  const locationRateLimiter = createRateLimiter({
    enabled: config.enableRateLimit,
    windowMs: config.rateLimitWindowMs,
    max: config.rateLimitLocationMax,
    bucket: 'location',
    redis: rateLimitRedis,
  });

  const supportRateLimiter = createRateLimiter({
    enabled: config.enableRateLimit,
    windowMs: config.rateLimitWindowMs,
    max: config.rateLimitSupportMax,
    bucket: 'support',
    redis: rateLimitRedis,
  });

  // Landing & health endpoints
  app.get('/', (_req, res) => {
    res.json({
      service: 'Tomato Live Backend',
      status: 'ok',
      docs: '/docs',
      openapi: '/openapi.json',
      health: '/health',
      modes: {
        database: db.dialect,
        geo: locationStore.mode,
        queue: dispatchQueue.mode,
        pubsub: eventBus.mode,
      },
      features: {
        batching: config.enableBatching,
        surge_aware_dispatch: config.enableSurge,
        rate_limiting: config.enableRateLimit,
        eval_hooks: config.enableEvalHooks,
      },
    });
  });

  app.get('/health', async (_req, res) => {
    const queueDepth = await dispatchQueue.size();
    res.json({
      status: 'ok',
      uptime_seconds: Math.round(process.uptime()),
      database: db.dialect,
      geo: locationStore.mode,
      queue: dispatchQueue.mode,
      queue_depth: queueDepth,
      pubsub: eventBus.mode,
    });
  });

  // OpenAPI documentation at /docs and raw JSON at /openapi.json
  app.get('/openapi.json', (_req, res) => res.json(openApiSpec));
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  // Routes
  app.use('/api/auth', authRateLimiter, createAuthRouter({ db, config, requireAuth }));
  app.use('/api/eval', createEvalRouter({ db, locationStore, config }));
  // Payment webhooks are exempt from user rate-limiting so provider bursts are never dropped.
  app.use('/api/payments', createPaymentRouter(paymentService));

  app.use(
    '/api/orders',
    apiRateLimiter,
    createOrderRouter({ orderService, requireAuth, requireRoles }),
    createTrackingRouter({ orderService, eventBus, requireAuth })
  );

  app.use(
    '/api/riders',
    createRiderRouter({
      riderService,
      dispatchWorker,
      requireAuth,
      requireRoles,
      locationRateLimiter,
    })
  );

  app.use(
    '/api/support',
    createSupportRouter({
      supportService,
      orderService,
      requireAuth,
      supportRateLimiter,
    })
  );

  app.use(
    '/api/ops',
    apiRateLimiter,
    createOpsRouter({
      db,
      locationStore,
      dispatchQueue,
      dispatchWorker,
      surgeService,
      supportCtx,
      config,
      requireAuth,
      requireRoles,
    })
  );

  app.use(notFoundHandler);
  app.use(errorHandler);

  const shutdown = async () => {
    dispatchWorker.stop();
    riderService.stopBackgroundJobs();
    await riderService.flushLocationsToDb().catch(() => {});
    await Promise.allSettled([
      dispatchQueue.close(),
      locationStore.close(),
      eventBus.close(),
      rateLimitRedis ? rateLimitRedis.quit() : Promise.resolve(),
      db.close(),
    ]);
  };

  return {
    app,
    config,
    db,
    locationStore,
    dispatchQueue,
    eventBus,
    riderService,
    dispatchWorker,
    orderService,
    paymentService,
    surgeService,
    supportService,
    shutdown,
  };
}
