import { Router } from 'express';
import { AppError } from '../../errors/AppError';
import { asyncHandler } from '../../middleware/validate';
import { PaymentService } from './paymentService';

export function createPaymentRouter(paymentService: PaymentService) {
  const router = Router();

  router.post(
    '/webhook',
    asyncHandler(async (req, res) => {
      if (!req.rawBody || req.rawBody.length === 0) {
        throw new AppError(400, 'BAD_REQUEST', 'Empty webhook body');
      }
      const signatureHeader = req.header('X-Signature');
      const result = await paymentService.processWebhook({
        signatureHeader,
        rawBody: req.rawBody,
      });
      res.status(200).json(result);
    })
  );

  return router;
}
