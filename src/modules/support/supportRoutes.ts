import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../errors/AppError';
import { asyncHandler, validateBody } from '../../middleware/validate';
import { OrderService } from '../orders/orderService';
import { SupportService } from './supportService';

const askSchema = z.object({
  order_id: z.string().min(1).optional(),
  question: z.string().min(1).max(1000),
});

export function createSupportRouter(params: {
  supportService: SupportService;
  orderService: OrderService;
  requireAuth: ReturnType<typeof import('../../middleware/auth').createAuthMiddleware>['requireAuth'];
  supportRateLimiter: import('express').RequestHandler;
}) {
  const { supportService, orderService, requireAuth, supportRateLimiter } = params;
  const router = Router();

  router.post(
    '/ask',
    requireAuth(),
    supportRateLimiter,
    validateBody(askSchema),
    asyncHandler(async (req, res) => {
      const body = req.body as z.infer<typeof askSchema>;

      let orderId = body.order_id;
      if (!orderId) {
        const match = body.question.match(/ord_[a-f0-9]{12,32}/i);
        orderId = match?.[0];
      }
      if (!orderId) {
        throw new AppError(
          400,
          'VALIDATION_ERROR',
          'Please provide order_id (or include an order ID like ord_... in the question)'
        );
      }

      const order = await orderService.getOrderById(orderId);
      if (order) {
        const allowed = await orderService.canUserAccessOrder(order, req.user!);
        if (!allowed) {
          throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
        }
      }

      const result = await supportService.ask({ orderId, question: body.question });
      res.json(result);
    })
  );

  return router;
}
