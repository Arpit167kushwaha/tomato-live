import { EventEmitter } from 'node:events';
import Redis from 'ioredis';

export interface OrderTrackingEvent {
  type: 'status.updated' | 'rider.assigned' | 'rider.location' | 'order.batched' | 'offer.created';
  order_id: string;
  timestamp: string;
  data: Record<string, unknown>;
}

export type TrackingEventHandler = (event: OrderTrackingEvent) => void;

export interface EventBus {
  readonly mode: 'redis' | 'memory';
  publish(orderId: string, event: OrderTrackingEvent): Promise<void>;
  subscribe(orderId: string, handler: TrackingEventHandler): () => void;
  close(): Promise<void>;
}

const CHANNEL_PREFIX = 'tomato:track:';

export class RedisEventBus implements EventBus {
  public readonly mode = 'redis' as const;
  private readonly handlers = new Map<string, Set<TrackingEventHandler>>();

  constructor(
    private readonly pub: Redis,
    private readonly sub: Redis
  ) {
    this.sub.on('message', (channel: string, message: string) => {
      if (!channel.startsWith(CHANNEL_PREFIX)) return;
      const orderId = channel.slice(CHANNEL_PREFIX.length);
      const set = this.handlers.get(orderId);
      if (!set || set.size === 0) return;
      try {
        const parsed = JSON.parse(message) as OrderTrackingEvent;
        for (const handler of set) {
          handler(parsed);
        }
      } catch {
        // Ignore malformed pub/sub message.
      }
    });
  }

  async publish(orderId: string, event: OrderTrackingEvent): Promise<void> {
    await this.pub.publish(`${CHANNEL_PREFIX}${orderId}`, JSON.stringify(event));
  }

  subscribe(orderId: string, handler: TrackingEventHandler): () => void {
    let set = this.handlers.get(orderId);
    const channel = `${CHANNEL_PREFIX}${orderId}`;
    if (!set) {
      set = new Set();
      this.handlers.set(orderId, set);
      void this.sub.subscribe(channel).catch((err) => {
        console.error(`[eventBus] subscribe failed for ${channel}:`, err.message);
      });
    }
    set.add(handler);

    return () => {
      const current = this.handlers.get(orderId);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.handlers.delete(orderId);
        void this.sub.unsubscribe(channel).catch(() => {});
      }
    };
  }

  async close(): Promise<void> {
    await Promise.all([this.pub.quit(), this.sub.quit()]);
  }
}

export class InMemoryEventBus implements EventBus {
  public readonly mode = 'memory' as const;
  private readonly emitter = new EventEmitter();

  constructor() {
    this.emitter.setMaxListeners(0); // Support many concurrent SSE listeners.
  }

  async publish(orderId: string, event: OrderTrackingEvent): Promise<void> {
    this.emitter.emit(orderId, event);
  }

  subscribe(orderId: string, handler: TrackingEventHandler): () => void {
    this.emitter.on(orderId, handler);
    return () => {
      this.emitter.off(orderId, handler);
    };
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}
