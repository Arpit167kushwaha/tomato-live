import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../errors/AppError';
import { asyncHandler, validateBody, validateQuery } from '../../middleware/validate';
import { OrderItem, OrderStatus } from '../../types/domain';
import { OrderService } from './orderService';

const orderItemSchema = z
  .object({
    name: z.string().min(1).max(160),
    quantity: z.number().int().min(1).max(50).default(1),
    unit_price: z.number().positive().max(100000).optional(),
    price: z.number().positive().max(100000).optional(),
  })
  .refine((item) => item.unit_price !== undefined || item.price !== undefined, {
    message: 'Each item must include unit_price (or price)',
  })
  .transform((item): OrderItem => ({
    name: item.name,
    quantity: item.quantity,
    unit_price: (item.unit_price ?? item.price)!,
  }));

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  items: z.array(orderItemSchema).min(1).max(50),
  dropoff: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    address: z.string().max(300).optional(),
  }),
  notes: z.string().max(500).optional(),
});

const statusUpdateSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

const listQuerySchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

export function createOrderRouter(params: {
  orderService: OrderService;
  requireAuth: ReturnType<typeof import('../../middleware/auth').createAuthMiddleware>['requireAuth'];
  requireRoles: ReturnType<typeof import('../../middleware/auth').createAuthMiddleware>['requireRoles'];
}) {
  const { orderService, requireAuth, requireRoles } = params;
  const router = Router();

  router.post(
    '/',
    requireAuth(),
    requireRoles('customer', 'admin'),
    validateBody(createOrderSchema),
    asyncHandler(async (req, res) => {
      const idempotencyKey = req.header('Idempotency-Key')?.trim();
      if (!idempotencyKey) {
        throw new AppError(
          400,
          'MISSING_IDEMPOTENCY_KEY',
          'Idempotency-Key header is required when creating an order'
        );
      }

      const body = req.body as z.infer<typeof createOrderSchema>;
      const result = await orderService.createOrder({
        customerId: req.user!.id,
        idempotencyKey,
        restaurantId: body.restaurant_id,
        items: body.items,
        dropoff: body.dropoff,
        notes: body.notes,
      });

      if (result.replayed) {
        res.setHeader('X-Idempotent-Replay', 'true');
      }
      res.status(result.statusCode).json(result.order);
    })
  );

  router.get(
    '/',
    requireAuth(),
    validateQuery(listQuerySchema),
    asyncHandler(async (req, res) => {
      const query = req.query as unknown as z.infer<typeof listQuerySchema>;
      const orders = await orderService.listOrders({
        user: req.user!,
        status: query.status as OrderStatus | undefined,
        limit: query.limit,
      });
      res.json({ orders });
    })
  );

  router.get(
    '/:id',
    requireAuth(),
    asyncHandler(async (req, res) => {
      const order = await orderService.getOrderById(req.params.id);
      if (!order) {
        throw new AppError(404, 'NOT_FOUND', `Order '${req.params.id}' not found`);
      }
      const allowed = await orderService.canUserAccessOrder(order, req.user!);
      if (!allowed) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
      }
      const serialized = await orderService.getSerializedOrder(order.id);
      res.json(serialized);
    })
  );

  router.post(
    '/:id/status',
    requireAuth(),
    validateBody(statusUpdateSchema),
    asyncHandler(async (req, res) => {
      const body = req.body as z.infer<typeof statusUpdateSchema>;
      const updated = await orderService.transitionStatus({
        orderId: req.params.id,
        targetStatus: body.status as OrderStatus,
        actor: req.user!,
        reason: body.reason,
      });
      res.json(updated);
    })
  );

  return router;
}
