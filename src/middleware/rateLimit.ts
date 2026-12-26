import { NextFunction, Request, Response } from 'express';
import Redis from 'ioredis';
import { AppError } from '../errors/AppError';

export interface RateLimiterOptions {
  enabled: boolean;
  windowMs: number;
  max: number;
  bucket: string;
  redis?: Redis | null;
  keyFn?: (req: Request) => string;
}

interface MemoryBucket {
  count: number;
  resetAt: number;
}

/**
 * Bonus: Fixed-window rate limiter supporting both Redis (multi-instance shared counters)
 * and in-memory fallback. Sets standard X-RateLimit-* and Retry-After headers.
 */
export function createRateLimiter(options: RateLimiterOptions) {
  const memoryBuckets = new Map<string, MemoryBucket>();

  // Periodic sweep of expired in-memory buckets to prevent unbounded memory growth.
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of memoryBuckets.entries()) {
      if (v.resetAt <= now) memoryBuckets.delete(k);
    }
  }, Math.max(30000, options.windowMs));
  cleanupTimer.unref();

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!options.enabled) return next();

    const identifier = options.keyFn
      ? options.keyFn(req)
      : req.user?.id ?? req.ip ?? req.socket.remoteAddress ?? 'unknown';
    const key = `tomato:rl:${options.bucket}:${identifier}`;
    const windowSec = Math.max(1, Math.ceil(options.windowMs / 1000));

    try {
      let count: number;
      let resetAtMs: number;

      if (options.redis) {
        count = await options.redis.incr(key);
        if (count === 1) {
          await options.redis.pexpire(key, options.windowMs);
          resetAtMs = Date.now() + options.windowMs;
        } else {
          const pttl = await options.redis.pttl(key);
          resetAtMs = Date.now() + (pttl > 0 ? pttl : options.windowMs);
        }
      } else {
        const now = Date.now();
        let entry = memoryBuckets.get(key);
        if (!entry || entry.resetAt <= now) {
          entry = { count: 0, resetAt: now + options.windowMs };
          memoryBuckets.set(key, entry);
        }
        entry.count += 1;
        count = entry.count;
        resetAtMs = entry.resetAt;
      }

      const remaining = Math.max(0, options.max - count);
      res.setHeader('X-RateLimit-Limit', String(options.max));
      res.setHeader('X-RateLimit-Remaining', String(remaining));
      res.setHeader('X-RateLimit-Reset', String(Math.ceil(resetAtMs / 1000)));

      if (count > options.max) {
        const retryAfterSec = Math.max(1, Math.ceil((resetAtMs - Date.now()) / 1000));
        res.setHeader('Retry-After', String(retryAfterSec));
        return next(
          new AppError(
            429,
            'RATE_LIMITED',
            `Rate limit exceeded for ${options.bucket}. Retry after ${retryAfterSec}s.`,
            { bucket: options.bucket, limit: options.max, window_seconds: windowSec }
          )
        );
      }

      next();
    } catch {
      // Fail open on transient rate-limiter Redis error so core dispatch keeps serving.
      next();
    }
  };
}
