import { Router } from 'express';
import { z } from 'zod';
import { AppConfig } from '../../config';
import { AppError } from '../../errors/AppError';
import { DbAdapter } from '../../infra/db';
import { LocationStore } from '../../infra/geo/locationStore';
import { asyncHandler, validateBody } from '../../middleware/validate';
import { generateId, hashPassword, signToken } from '../../utils/crypto';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

/**
 * Automated evaluation test hook (gated by ENABLE_EVAL_HOOKS=true).
 * Creates fresh riders, restaurants, and customers near the requested coordinate
 * and returns JWT tokens for each actor in the exact contract format.
 */
export function createEvalRouter(params: {
  db: DbAdapter;
  locationStore: LocationStore;
  config: AppConfig;
}) {
  const { db, locationStore, config } = params;
  const router = Router();

  router.post(
    '/actors',
    validateBody(evalActorsSchema),
    asyncHandler(async (req, res) => {
      if (!config.enableEvalHooks) {
        throw new AppError(
          403,
          'EVAL_HOOKS_DISABLED',
          'Eval hooks are disabled. Set ENABLE_EVAL_HOOKS=true to enable.'
        );
      }

      const body = req.body as z.infer<typeof evalActorsSchema>;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const dummyHash = hashPassword(generateId('pwd'));

      const riders: Array<{ id: string; token: string; capacity: number }> = [];
      const restaurants: Array<{ id: string; token: string }> = [];
      const customers: Array<{ id: string; token: string }> = [];

      const seededLocations: Array<{ rider_id: string; lat: number; lng: number }> = [];

      await db.withTransaction(async (tx) => {
        for (let i = 0; i < body.riders; i++) {
          const id = generateId('rdr');
          const name = `Eval Rider ${i + 1}`;
          const email = `${id}@eval.tomato.local`;
          // Spread riders gently around `near` (within ~0.6 km) so GEO queries return realistic distances.
          const angle = (i * 2.39996) % (Math.PI * 2);
          const distDeg = 0.001 + (i % 10) * 0.0005;
          const lat = body.near.lat + Math.sin(angle) * distDeg;
          const lng = body.near.lng + Math.cos(angle) * distDeg;

          await tx.query(
            `INSERT INTO users (id, email, name, role, password_hash, created_at)
             VALUES ($1, $2, $3, 'rider', $4, $5)`,
            [id, email, name, dummyHash, nowIso]
          );
          await tx.query(
            `INSERT INTO riders (id, name, capacity, active_load, is_online, lat, lng, last_seen_at, created_at, updated_at)
             VALUES ($1, $2, $3, 0, $4, $5, $6, $7, $8, $8)`,
            [id, name, body.rider_capacity, true, lat, lng, nowIso, nowIso]
          );

          seededLocations.push({ rider_id: id, lat, lng });
          const token = signToken(
            { sub: id, role: 'rider', name, email },
            config.jwtSecret,
            config.jwtExpiresIn
          );
          riders.push({ id, token, capacity: body.rider_capacity });
        }

        for (let i = 0; i < body.restaurants; i++) {
          const id = generateId('rst');
          const name = `Eval Restaurant ${i + 1}`;
          const email = `${id}@eval.tomato.local`;
          const lat = body.near.lat + (i % 5) * 0.0008;
          const lng = body.near.lng + Math.floor(i / 5) * 0.0008;

          await tx.query(
            `INSERT INTO users (id, email, name, role, password_hash, created_at)
             VALUES ($1, $2, $3, 'restaurant', $4, $5)`,
            [id, email, name, dummyHash, nowIso]
          );
          await tx.query(
            `INSERT INTO restaurants (id, owner_id, name, lat, lng, address, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [id, id, name, lat, lng, 'Eval Street', nowIso]
          );

          const token = signToken(
            { sub: id, role: 'restaurant', name, email },
            config.jwtSecret,
            config.jwtExpiresIn
          );
          restaurants.push({ id, token });
        }

        for (let i = 0; i < body.customers; i++) {
          const id = generateId('cus');
          const name = `Eval Customer ${i + 1}`;
          const email = `${id}@eval.tomato.local`;

          await tx.query(
            `INSERT INTO users (id, email, name, role, password_hash, created_at)
             VALUES ($1, $2, $3, 'customer', $4, $5)`,
            [id, email, name, dummyHash, nowIso]
          );

          const token = signToken(
            { sub: id, role: 'customer', name, email },
            config.jwtSecret,
            config.jwtExpiresIn
          );
          customers.push({ id, token });
        }
      });

      // Populate hot-path GEO store immediately so created riders can receive offers right away.
      for (const loc of seededLocations) {
        await locationStore.setLocation(
          {
            rider_id: loc.rider_id,
            lat: loc.lat,
            lng: loc.lng,
            heading: 0,
            speed_mps: 6.1,
            timestamp_ms: nowMs,
          },
          config.riderOfflineSeconds
        );
      }

      res.status(201).json({ riders, restaurants, customers });
    })
  );

  return router;
}
