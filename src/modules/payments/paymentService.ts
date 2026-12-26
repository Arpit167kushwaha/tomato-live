import { z } from 'zod';
import { AppConfig } from '../../config';
import { AppError } from '../../errors/AppError';
import { DbAdapter, isUniqueConstraintError } from '../../infra/db';
import { EventBus } from '../../infra/pubsub/eventBus';
import { OrderStatus, PaymentStatus, StatusHistoryEntry } from '../../types/domain';
import { sha256Hex, verifyWebhookSignature } from '../../utils/crypto';

export const webhookPayloadSchema = z.object({
  id: z.string().min(1).max(200),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.number().nonnegative().optional(),
  }),
});

export type WebhookPayload = z.infer<typeof webhookPayloadSchema>;

export class PaymentService {
  constructor(
    private readonly db: DbAdapter,
    private readonly eventBus: EventBus,
    private readonly config: AppConfig
  ) {}

  async processWebhook(params: { signatureHeader: string | undefined; rawBody: Buffer }) {
    if (!this.config.paymentWebhookSecret) {
      throw new AppError(
        500,
        'INTERNAL_ERROR',
        'PAYMENT_WEBHOOK_SECRET is not configured on this server'
      );
    }

    const verification = verifyWebhookSignature(
      this.config.paymentWebhookSecret,
      params.signatureHeader,
      params.rawBody,
      this.config.webhookToleranceSeconds
    );

    if (!verification.ok) {
      if (verification.reason === 'EXPIRED') {
        throw new AppError(
          401,
          'PAYMENT_TIMESTAMP_EXPIRED',
          'Webhook timestamp is outside the allowed replay tolerance window',
          { tolerance_seconds: this.config.webhookToleranceSeconds }
        );
      }
      throw new AppError(
        401,
        'PAYMENT_SIGNATURE_INVALID',
        `Invalid webhook signature (${verification.reason})`
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(params.rawBody.toString('utf8'));
    } catch {
      throw new AppError(400, 'BAD_REQUEST', 'Webhook body must be valid JSON');
    }

    const parsed = webhookPayloadSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new AppError(400, 'VALIDATION_ERROR', 'Invalid webhook payload', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      });
    }

    const event = parsed.data;
    const payloadHash = sha256Hex(params.rawBody);
    const now = new Date().toISOString();

    let publishedStatus: { orderId: string; status: OrderStatus; paymentStatus: PaymentStatus } | null =
      null;

    try {
      const outcome = await this.db.withTransaction(async (tx) => {
        // 1. Idempotency check via unique primary key on webhook_events.event_id
        const existingEvent = await tx.query<{ event_id: string }>(
          `SELECT event_id FROM webhook_events WHERE event_id = $1`,
          [event.id]
        );
        if (existingEvent.rowCount > 0) {
          return {
            received: true,
            duplicate: true,
            event_id: event.id,
            order_id: event.data.order_id,
          };
        }

        // 2. Lock and inspect target order.
        const orderRes = await tx.query<{
          id: string;
          status: OrderStatus;
          payment_status: PaymentStatus;
          total: number;
          status_history_json: string;
        }>(
          `SELECT id, status, payment_status, total, status_history_json
           FROM orders WHERE id = $1${tx.forUpdate()}`,
          [event.data.order_id]
        );

        if (orderRes.rowCount === 0) {
          throw new AppError(404, 'NOT_FOUND', `Order '${event.data.order_id}' not found`);
        }
        const order = orderRes.rows[0];

        if (event.type === 'payment.succeeded') {
          if (
            event.data.amount !== undefined &&
            Math.abs(event.data.amount - Number(order.total)) > 0.01
          ) {
            throw new AppError(
              400,
              'PAYMENT_AMOUNT_MISMATCH',
              `Payment amount ${event.data.amount} does not match order total ${order.total}`,
              { expected: Number(order.total), received: event.data.amount }
            );
          }

          await tx.query(
            `INSERT INTO webhook_events (event_id, event_type, order_id, payload_hash, processed_at)
             VALUES ($1, $2, $3, $4, $5)`,
            [event.id, event.type, order.id, payloadHash, now]
          );

          const history = JSON.parse(order.status_history_json) as StatusHistoryEntry[];
          let nextStatus = order.status;
          if (order.status === 'PLACED') {
            nextStatus = 'ACCEPTED';
            history.push({
              status: 'ACCEPTED',
              at: now,
              by_role: 'system',
              reason: `payment.succeeded (${event.id})`,
            });
          }

          await tx.query(
            `UPDATE orders
             SET payment_status = 'PAID',
                 status = $1,
                 status_history_json = $2,
                 updated_at = $3
             WHERE id = $4`,
            [nextStatus, JSON.stringify(history), now, order.id]
          );

          publishedStatus = {
            orderId: order.id,
            status: nextStatus,
            paymentStatus: 'PAID',
          };

          return {
            received: true,
            duplicate: false,
            event_id: event.id,
            order_id: order.id,
            order_status: nextStatus,
            payment_status: 'PAID',
          };
        }

        // payment.failed
        await tx.query(
          `INSERT INTO webhook_events (event_id, event_type, order_id, payload_hash, processed_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [event.id, event.type, order.id, payloadHash, now]
        );

        if (order.payment_status !== 'PAID') {
          await tx.query(
            `UPDATE orders SET payment_status = 'FAILED', updated_at = $1 WHERE id = $2`,
            [now, order.id]
          );
          publishedStatus = {
            orderId: order.id,
            status: order.status,
            paymentStatus: 'FAILED',
          };
        }

        return {
          received: true,
          duplicate: false,
          event_id: event.id,
          order_id: order.id,
          order_status: order.status,
          payment_status: order.payment_status === 'PAID' ? 'PAID' : 'FAILED',
        };
      });

      if (publishedStatus) {
        const update = publishedStatus as {
          orderId: string;
          status: OrderStatus;
          paymentStatus: PaymentStatus;
        };
        await this.eventBus.publish(update.orderId, {
          type: 'status.updated',
          order_id: update.orderId,
          timestamp: now,
          data: {
            status: update.status,
            payment_status: update.paymentStatus,
          },
        });
      }

      return outcome;
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return {
          received: true,
          duplicate: true,
          event_id: event.id,
          order_id: event.data.order_id,
        };
      }
      throw err;
    }
  }
}
