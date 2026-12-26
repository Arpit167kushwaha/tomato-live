import { NextFunction, Request, Response } from 'express';
import { AppError, formatErrorBody } from '../errors/AppError';

export function notFoundHandler(req: Request, res: Response): void {
  res
    .status(404)
    .json(formatErrorBody('NOT_FOUND', `Route not found: ${req.method} ${req.path}`, req.requestId));
}

export function errorHandler(
  err: unknown,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (err instanceof AppError) {
    res
      .status(err.statusCode)
      .json(formatErrorBody(err.code, err.message, req.requestId, err.details));
    return;
  }

  // Handle malformed JSON bodies from express.json().
  if (err && typeof err === 'object' && 'type' in err && (err as { type: string }).type === 'entity.parse.failed') {
    res
      .status(400)
      .json(formatErrorBody('BAD_REQUEST', 'Malformed JSON request body', req.requestId));
    return;
  }

  console.error(`[error] requestId=${req.requestId}`, err);
  res
    .status(500)
    .json(formatErrorBody('INTERNAL_ERROR', 'An unexpected internal error occurred', req.requestId));
}
