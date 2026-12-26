export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'BAD_REQUEST'
  | 'MISSING_IDEMPOTENCY_KEY'
  | 'IDEMPOTENCY_KEY_REUSED'
  | 'INVALID_TRANSITION'
  | 'PAYMENT_REQUIRED'
  | 'PAYMENT_SIGNATURE_INVALID'
  | 'PAYMENT_TIMESTAMP_EXPIRED'
  | 'PAYMENT_AMOUNT_MISMATCH'
  | 'OFFER_EXPIRED'
  | 'OFFER_NOT_PENDING'
  | 'ORDER_ALREADY_ASSIGNED'
  | 'ORDER_NOT_READY'
  | 'RIDER_AT_CAPACITY'
  | 'RATE_LIMITED'
  | 'EVAL_HOOKS_DISABLED'
  | 'INTERNAL_ERROR';

export class AppError extends Error {
  public readonly statusCode: number;
  public readonly code: ErrorCode;
  public readonly details?: unknown;

  constructor(statusCode: number, code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Error.captureStackTrace?.(this, AppError);
  }
}

export interface ApiErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    details?: unknown;
    requestId?: string;
  };
}

export function formatErrorBody(
  code: ErrorCode,
  message: string,
  requestId?: string,
  details?: unknown
): ApiErrorBody {
  const body: ApiErrorBody = {
    error: {
      code,
      message,
      ...(details !== undefined ? { details } : {}),
      ...(requestId ? { requestId } : {}),
    },
  };
  return body;
}
