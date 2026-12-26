import { NextFunction, Request, Response } from 'express';
import { AppError } from '../errors/AppError';
import { UserRole } from '../types/domain';
import { verifyToken } from '../utils/crypto';

export function createAuthMiddleware(jwtSecret: string) {
  function extractToken(req: Request, allowQueryToken: boolean): string | null {
    const authHeader = req.header('Authorization');
    if (authHeader?.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }
    if (allowQueryToken && typeof req.query.token === 'string' && req.query.token.trim()) {
      return req.query.token.trim();
    }
    return null;
  }

  function requireAuth(options: { allowQueryToken?: boolean } = {}) {
    return (req: Request, _res: Response, next: NextFunction): void => {
      const token = extractToken(req, Boolean(options.allowQueryToken));
      if (!token) {
        return next(new AppError(401, 'UNAUTHORIZED', 'Missing Bearer authorization token'));
      }
      try {
        const payload = verifyToken(token, jwtSecret);
        req.user = {
          id: payload.sub,
          role: payload.role,
          name: payload.name,
          email: payload.email,
        };
        next();
      } catch {
        next(new AppError(401, 'UNAUTHORIZED', 'Invalid or expired authorization token'));
      }
    };
  }

  function requireRoles(...roles: UserRole[]) {
    return (req: Request, _res: Response, next: NextFunction): void => {
      if (!req.user) {
        return next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
      }
      if (!roles.includes(req.user.role)) {
        return next(
          new AppError(
            403,
            'FORBIDDEN',
            `Role '${req.user.role}' is not allowed to perform this action`,
            { required_roles: roles }
          )
        );
      }
      next();
    };
  }

  return { requireAuth, requireRoles };
}
