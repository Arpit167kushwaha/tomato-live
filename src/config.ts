import dotenv from 'dotenv';

dotenv.config();

function toBool(value: string | undefined, defaultValue: boolean): boolean {
  if (value === undefined || value === '') return defaultValue;
  return value.toLowerCase() === 'true' || value === '1';
}

function toInt(value: string | undefined, defaultValue: number): number {
  if (value === undefined || value === '') return defaultValue;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

function toFloat(value: string | undefined, defaultValue: number): number {
  if (value === undefined || value === '') return defaultValue;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

export interface AppConfig {
  port: number;
  nodeEnv: string;
  jwtSecret: string;
  jwtExpiresIn: string;
  databaseUrl: string | undefined;
  sqlitePath: string;
  redisUrl: string | undefined;
  paymentWebhookSecret: string;
  webhookToleranceSeconds: number;
  enableEvalHooks: boolean;
  offerTtlSeconds: number;
  riderOfflineSeconds: number;
  dispatchBaseRadiusKm: number;
  dispatchMaxRadiusKm: number;
  dispatchPollIntervalMs: number;
  locationDbFlushIntervalMs: number;
  enableBatching: boolean;
  batchMaxPickupDistKm: number;
  batchMaxDropoffDistKm: number;
  enableSurge: boolean;
  enableRateLimit: boolean;
  rateLimitWindowMs: number;
  rateLimitApiMax: number;
  rateLimitAuthMax: number;
  rateLimitSupportMax: number;
  rateLimitLocationMax: number;
  geminiApiKey: string | undefined;
  geminiModel: string;
  openaiApiKey: string | undefined;
  openaiModel: string;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  const nodeEnv = overrides.nodeEnv ?? process.env.NODE_ENV ?? 'development';
  const jwtSecret =
    overrides.jwtSecret ??
    process.env.JWT_SECRET ??
    (nodeEnv === 'production'
      ? ''
      : 'dev_only_tomato_live_jwt_secret_change_in_production_32chars');

  if (nodeEnv === 'production' && !jwtSecret) {
    throw new Error('JWT_SECRET must be set in production');
  }

  return {
    port: overrides.port ?? toInt(process.env.PORT, 3000),
    nodeEnv,
    jwtSecret,
    jwtExpiresIn: overrides.jwtExpiresIn ?? process.env.JWT_EXPIRES_IN ?? '7d',
    databaseUrl:
      overrides.databaseUrl !== undefined
        ? overrides.databaseUrl
        : process.env.DATABASE_URL || undefined,
    sqlitePath: overrides.sqlitePath ?? process.env.SQLITE_PATH ?? './tomato.sqlite',
    redisUrl:
      overrides.redisUrl !== undefined
        ? overrides.redisUrl
        : process.env.REDIS_URL || undefined,
    paymentWebhookSecret:
      overrides.paymentWebhookSecret ?? process.env.PAYMENT_WEBHOOK_SECRET ?? '',
    webhookToleranceSeconds:
      overrides.webhookToleranceSeconds ?? toInt(process.env.WEBHOOK_TOLERANCE_SECONDS, 300),
    enableEvalHooks:
      overrides.enableEvalHooks ?? toBool(process.env.ENABLE_EVAL_HOOKS, false),
    offerTtlSeconds: overrides.offerTtlSeconds ?? toInt(process.env.OFFER_TTL_SECONDS, 30),
    riderOfflineSeconds:
      overrides.riderOfflineSeconds ?? toInt(process.env.RIDER_OFFLINE_SECONDS, 60),
    dispatchBaseRadiusKm:
      overrides.dispatchBaseRadiusKm ?? toFloat(process.env.DISPATCH_BASE_RADIUS_KM, 5),
    dispatchMaxRadiusKm:
      overrides.dispatchMaxRadiusKm ?? toFloat(process.env.DISPATCH_MAX_RADIUS_KM, 20),
    dispatchPollIntervalMs:
      overrides.dispatchPollIntervalMs ?? toInt(process.env.DISPATCH_POLL_INTERVAL_MS, 250),
    locationDbFlushIntervalMs:
      overrides.locationDbFlushIntervalMs ??
      toInt(process.env.LOCATION_DB_FLUSH_INTERVAL_MS, 10000),
    enableBatching: overrides.enableBatching ?? toBool(process.env.ENABLE_BATCHING, true),
    batchMaxPickupDistKm:
      overrides.batchMaxPickupDistKm ?? toFloat(process.env.BATCH_MAX_PICKUP_DIST_KM, 1.5),
    batchMaxDropoffDistKm:
      overrides.batchMaxDropoffDistKm ?? toFloat(process.env.BATCH_MAX_DROPOFF_DIST_KM, 3.0),
    enableSurge: overrides.enableSurge ?? toBool(process.env.ENABLE_SURGE, true),
    enableRateLimit: overrides.enableRateLimit ?? toBool(process.env.ENABLE_RATE_LIMIT, true),
    rateLimitWindowMs:
      overrides.rateLimitWindowMs ?? toInt(process.env.RATE_LIMIT_WINDOW_MS, 60000),
    rateLimitApiMax: overrides.rateLimitApiMax ?? toInt(process.env.RATE_LIMIT_API_MAX, 300),
    rateLimitAuthMax: overrides.rateLimitAuthMax ?? toInt(process.env.RATE_LIMIT_AUTH_MAX, 30),
    rateLimitSupportMax:
      overrides.rateLimitSupportMax ?? toInt(process.env.RATE_LIMIT_SUPPORT_MAX, 30),
    rateLimitLocationMax:
      overrides.rateLimitLocationMax ?? toInt(process.env.RATE_LIMIT_LOCATION_MAX, 1200),
    geminiApiKey:
      overrides.geminiApiKey !== undefined
        ? overrides.geminiApiKey
        : process.env.GEMINI_API_KEY || undefined,
    geminiModel: overrides.geminiModel ?? process.env.GEMINI_MODEL ?? 'gemini-2.0-flash',
    openaiApiKey:
      overrides.openaiApiKey !== undefined
        ? overrides.openaiApiKey
        : process.env.OPENAI_API_KEY || undefined,
    openaiModel: overrides.openaiModel ?? process.env.OPENAI_MODEL ?? 'gpt-4o-mini',
  };
}
