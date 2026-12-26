import { Router } from 'express';
import { AppError } from '../../errors/AppError';
import { EventBus, OrderTrackingEvent } from '../../infra/pubsub/eventBus';
import { asyncHandler } from '../../middleware/validate';
import { OrderService } from '../orders/orderService';

export function createTrackingRouter(params: {
  orderService: OrderService;
  eventBus: EventBus;
  requireAuth: ReturnType<typeof import('../../middleware/auth').createAuthMiddleware>['requireAuth'];
}) {
  const { orderService, eventBus, requireAuth } = params;
  const router = Router();

  /**
   * GET /api/orders/:id/track
   * Server-Sent Events (SSE) stream for live order status, rider assignment,
   * real-time rider coordinates, batching updates, and dynamically recalculated ETA.
   * Accepts Bearer token header OR ?token=<jwt> query param for browser EventSource compatibility.
   */
  router.get(
    '/:id/track',
    requireAuth({ allowQueryToken: true }),
    asyncHandler(async (req, res) => {
      const orderId = req.params.id;
      const order = await orderService.getOrderById(orderId);
      if (!order) {
        throw new AppError(404, 'NOT_FOUND', `Order '${orderId}' not found`);
      }

      const allowed = await orderService.canUserAccessOrder(order, req.user!);
      if (!allowed) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have access to track this order');
      }

      // Configure SSE headers (disable proxy buffering for Render/Nginx/Cloudflare).
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();

      const writeEvent = (eventName: string, payload: unknown): void => {
        if (res.writableEnded) return;
        res.write(`event: ${eventName}\n`);
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      };

      // Immediately push initial grounded snapshot.
      const snapshot = await orderService.getSerializedOrder(orderId);
      writeEvent('snapshot', snapshot);

      const unsubscribe = eventBus.subscribe(orderId, (event: OrderTrackingEvent) => {
        writeEvent(event.type, event);
      });

      // Keepalive comment every 15s so idle connections stay open through reverse proxies.
      const keepAlive = setInterval(() => {
        if (res.writableEnded) return;
        res.write(`: keepalive ${Date.now()}\n\n`);
      }, 15000);
      keepAlive.unref();

      const cleanup = () => {
        clearInterval(keepAlive);
        unsubscribe();
      };

      req.on('close', cleanup);
      req.on('aborted', cleanup);
      res.on('close', cleanup);
    })
  );

  return router;
}
