import { Router } from 'express';
import { z } from 'zod';
import { AppConfig } from '../../config';
import { AppError } from '../../errors/AppError';
import { DbAdapter, isUniqueConstraintError } from '../../infra/db';
import { asyncHandler, validateBody } from '../../middleware/validate';
import { UserRecord, UserRole } from '../../types/domain';
import { generateId, hashPassword, signToken, verifyPassword } from '../../utils/crypto';

const registerSchema = z.object({
  email: z.string().email().max(255),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(120),
  role: z.enum(['customer', 'restaurant', 'rider']).default('customer'),
  // Optional metadata when creating a restaurant or rider account
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  address: z.string().max(255).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export function createAuthRouter(params: {
  db: DbAdapter;
  config: AppConfig;
  requireAuth: ReturnType<typeof import('../../middleware/auth').createAuthMiddleware>['requireAuth'];
}) {
  const { db, config, requireAuth } = params;
  const router = Router();

  router.post(
    '/register',
    validateBody(registerSchema),
    asyncHandler(async (req, res) => {
      const { email, password, name, role, lat, lng, address, capacity } = req.body as z.infer<
        typeof registerSchema
      >;
      const normalizedEmail = email.trim().toLowerCase();
      const userId = generateId(role === 'rider' ? 'rdr' : role === 'restaurant' ? 'own' : 'cus');
      const now = new Date().toISOString();
      const passwordHash = hashPassword(password);

      let restaurantId: string | undefined;

      try {
        await db.withTransaction(async (tx) => {
          await tx.query(
            `INSERT INTO users (id, email, name, role, password_hash, created_at)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [userId, normalizedEmail, name, role, passwordHash, now]
          );

          if (role === 'restaurant') {
            restaurantId = generateId('rst');
            await tx.query(
              `INSERT INTO restaurants (id, owner_id, name, lat, lng, address, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7)`,
              [restaurantId, userId, name, lat ?? 12.9716, lng ?? 77.5946, address ?? null, now]
            );
          }

          if (role === 'rider') {
            await tx.query(
              `INSERT INTO riders (id, name, capacity, active_load, is_online, lat, lng, created_at, updated_at)
               VALUES ($1, $2, $3, 0, $4, $5, $6, $7, $8)`,
              [userId, name, capacity ?? 2, false, lat ?? null, lng ?? null, now, now]
            );
          }
        });
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          throw new AppError(409, 'CONFLICT', 'An account with this email already exists');
        }
        throw err;
      }

      const token = signToken(
        { sub: userId, role: role as UserRole, name, email: normalizedEmail },
        config.jwtSecret,
        config.jwtExpiresIn
      );

      res.status(201).json({
        token,
        user: {
          id: userId,
          email: normalizedEmail,
          name,
          role,
          ...(restaurantId ? { restaurant_id: restaurantId } : {}),
        },
      });
    })
  );

  router.post(
    '/login',
    validateBody(loginSchema),
    asyncHandler(async (req, res) => {
      const { email, password } = req.body as z.infer<typeof loginSchema>;
      const normalizedEmail = email.trim().toLowerCase();

      const result = await db.query<UserRecord>(
        `SELECT id, email, name, role, password_hash, created_at
         FROM users WHERE email = $1`,
        [normalizedEmail]
      );

      const user = result.rows[0];
      if (!user || !verifyPassword(password, user.password_hash)) {
        throw new AppError(401, 'UNAUTHORIZED', 'Invalid email or password');
      }

      const token = signToken(
        { sub: user.id, role: user.role, name: user.name, email: user.email },
        config.jwtSecret,
        config.jwtExpiresIn
      );

      res.json({
        token,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
        },
      });
    })
  );

  router.get(
    '/me',
    requireAuth(),
    asyncHandler(async (req, res) => {
      res.json({ user: req.user });
    })
  );

  return router;
}
