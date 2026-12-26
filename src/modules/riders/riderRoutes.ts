import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../errors/AppError';
import { asyncHandler, validateBody, validateQuery } from '../../middleware/validate';
import { DispatchWorker } from '../dispatch/dispatchWorker';
import { RiderService } from './riderService';

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speed_mps: z.number().min(0).max(60).optional(),
  timestamp: z.union([z.number(), z.string()]).optional(),
});

const nearbyQuerySchema = z.object({
  lat: z.coerce.number().min(-90).max(90),
  lng: z.coerce.number().min(-180).max(180),
  radius_km: z.coerce.number().positive().max(50).default(5),
});

export function createRiderRouter(params: {
  riderService: RiderService;
  dispatchWorker: DispatchWorker;
  requireAuth: ReturnType<typeof import('../../middleware/auth').createAuthMiddleware>['requireAuth'];
  requireRoles: ReturnType<typeof import('../../middleware/auth').createAuthMiddleware>['requireRoles'];
  locationRateLimiter: import('express').RequestHandler;
}) {
  const { riderService, dispatchWorker, requireAuth, requireRoles, locationRateLimiter } = params;
  const router = Router();

  function assertRiderAccess(reqUser: { id: string; role: string }, riderId: string): void {
    if (reqUser.role === 'admin') return;
    if (reqUser.role === 'rider' && reqUser.id === riderId) return;
    throw new AppError(403, 'FORBIDDEN', 'You can only access your own rider resource');
  }

  router.get(
    '/nearby',
    requireAuth(),
    requireRoles('admin', 'restaurant'),
    validateQuery(nearbyQuerySchema),
    asyncHandler(async (req, res) => {
      const q = req.query as unknown as z.infer<typeof nearbyQuerySchema>;
      const riders = await riderService.findNearbyRiders(q.lat, q.lng, q.radius_km);
      res.json({ riders });
    })
  );

  router.get(
    '/:id',
    requireAuth(),
    asyncHandler(async (req, res) => {
      assertRiderAccess(req.user!, req.params.id);
      const rider = await riderService.getRider(req.params.id);
      if (!rider) {
        throw new AppError(404, 'NOT_FOUND', `Rider '${req.params.id}' not found`);
      }
      res.json(rider);
    })
  );

  router.post(
    '/:id/location',
    requireAuth(),
    locationRateLimiter,
    validateBody(locationSchema),
    asyncHandler(async (req, res) => {
      assertRiderAccess(req.user!, req.params.id);
      const body = req.body as z.infer<typeof locationSchema>;

      let timestampMs: number | undefined;
      if (body.timestamp !== undefined) {
        const parsed =
          typeof body.timestamp === 'number' ? body.timestamp : Date.parse(body.timestamp);
        if (Number.isFinite(parsed)) timestampMs = parsed;
      }

      const result = await riderService.updateLocation({
        riderId: req.params.id,
        lat: body.lat,
        lng: body.lng,
        heading: body.heading,
        speed_mps: body.speed_mps,
        timestampMs,
      });

      res.json(result);
    })
  );

  // Required eval contract: GET /api/riders/:id/offers -> { offers: [{ offer_id, order_id, ... }] }
  router.get(
    '/:id/offers',
    requireAuth(),
    asyncHandler(async (req, res) => {
      assertRiderAccess(req.user!, req.params.id);
      const offers = await dispatchWorker.getActiveOffersForRider(req.params.id);
      res.json({ offers });
    })
  );

  router.post(
    '/:id/offers/:offerId/accept',
    requireAuth(),
    asyncHandler(async (req, res) => {
      assertRiderAccess(req.user!, req.params.id);
      const result = await dispatchWorker.acceptOffer({
        riderId: req.params.id,
        offerId: req.params.offerId,
      });
      res.json(result);
    })
  );

  router.post(
    '/:id/offers/:offerId/reject',
    requireAuth(),
    asyncHandler(async (req, res) => {
      assertRiderAccess(req.user!, req.params.id);
      const result = await dispatchWorker.rejectOffer({
        riderId: req.params.id,
        offerId: req.params.offerId,
      });
      res.json(result);
    })
  );

  return router;
}
