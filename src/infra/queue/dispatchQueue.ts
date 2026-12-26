import Redis from 'ioredis';
import { generateId } from '../../utils/crypto';

export type DispatchJob =
  | {
      id: string;
      type: 'DISPATCH_ORDER';
      orderId: string;
      attempt: number;
      excludedRiderIds: string[];
    }
  | {
      id: string;
      type: 'OFFER_TIMEOUT';
      offerId: string;
      orderId: string;
      riderId: string;
      attempt: number;
      excludedRiderIds: string[];
    };

export type NewDispatchJob =
  | Omit<Extract<DispatchJob, { type: 'DISPATCH_ORDER' }>, 'id'>
  | Omit<Extract<DispatchJob, { type: 'OFFER_TIMEOUT' }>, 'id'>;

export interface DispatchQueue {
  readonly mode: 'redis' | 'memory';
  enqueue(job: NewDispatchJob, delayMs?: number): Promise<string>;
  claimDue(maxBatch?: number): Promise<DispatchJob[]>;
  size(): Promise<number>;
  close(): Promise<void>;
}

const QUEUE_KEY = 'tomato:dispatch:jobs';

/**
 * Atomic Lua script: fetches up to ARGV[2] jobs with score <= ARGV[1] (current timestamp ms)
 * and removes them from the sorted set in a single Redis round-trip so two workers never
 * claim the same job.
 */
const CLAIM_DUE_LUA = `
local items = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, ARGV[2])
if #items > 0 then
  redis.call('ZREM', KEYS[1], unpack(items))
end
return items
`;

export class RedisDispatchQueue implements DispatchQueue {
  public readonly mode = 'redis' as const;

  constructor(private readonly redis: Redis) {}

  async enqueue(job: NewDispatchJob, delayMs = 0): Promise<string> {
    const id = generateId('job');
    const fullJob = { ...job, id } as DispatchJob;
    const runAt = Date.now() + Math.max(0, delayMs);
    await this.redis.zadd(QUEUE_KEY, runAt, JSON.stringify(fullJob));
    return id;
  }

  async claimDue(maxBatch = 25): Promise<DispatchJob[]> {
    const nowMs = Date.now();
    const raw = (await this.redis.eval(
      CLAIM_DUE_LUA,
      1,
      QUEUE_KEY,
      String(nowMs),
      String(maxBatch)
    )) as string[];

    if (!Array.isArray(raw) || raw.length === 0) return [];
    const jobs: DispatchJob[] = [];
    for (const item of raw) {
      try {
        jobs.push(JSON.parse(item) as DispatchJob);
      } catch {
        // Skip corrupted entries.
      }
    }
    return jobs;
  }

  async size(): Promise<number> {
    return this.redis.zcard(QUEUE_KEY);
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}

interface ScheduledItem {
  runAt: number;
  job: DispatchJob;
}

export class InMemoryDispatchQueue implements DispatchQueue {
  public readonly mode = 'memory' as const;
  private readonly items: ScheduledItem[] = [];

  async enqueue(job: NewDispatchJob, delayMs = 0): Promise<string> {
    const id = generateId('job');
    const fullJob = { ...job, id } as DispatchJob;
    this.items.push({ runAt: Date.now() + Math.max(0, delayMs), job: fullJob });
    return id;
  }

  async claimDue(maxBatch = 25): Promise<DispatchJob[]> {
    const nowMs = Date.now();
    const due: DispatchJob[] = [];
    const remaining: ScheduledItem[] = [];

    this.items.sort((a, b) => a.runAt - b.runAt);
    for (const entry of this.items) {
      if (due.length < maxBatch && entry.runAt <= nowMs) {
        due.push(entry.job);
      } else {
        remaining.push(entry);
      }
    }

    this.items.length = 0;
    this.items.push(...remaining);
    return due;
  }

  async size(): Promise<number> {
    return this.items.length;
  }

  async close(): Promise<void> {
    this.items.length = 0;
  }
}
