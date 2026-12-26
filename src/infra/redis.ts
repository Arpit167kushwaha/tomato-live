import Redis from 'ioredis';

export function createRedisClient(redisUrl: string, label: string): Redis {
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
  });

  client.on('error', (err) => {
    console.error(`[redis:${label}] error:`, err.message);
  });

  return client;
}
