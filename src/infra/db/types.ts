export interface QueryResult<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number;
}

export interface DbClient {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  /** Returns ' FOR UPDATE' on Postgres for row-level locking, empty string on SQLite (uses BEGIN IMMEDIATE). */
  forUpdate(): string;
}

export interface DbAdapter extends DbClient {
  readonly dialect: 'postgres' | 'sqlite';
  init(): Promise<void>;
  withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * Helper to check if a database error is a unique constraint violation across Postgres and SQLite.
 */
export function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; errcode?: number; message?: string };
  if (e.code === '23505') return true; // Postgres unique_violation
  if (e.code === 'ERR_SQLITE_ERROR' && typeof e.message === 'string') {
    return e.message.toUpperCase().includes('UNIQUE CONSTRAINT');
  }
  if (typeof e.message === 'string') {
    return (
      e.message.toUpperCase().includes('UNIQUE CONSTRAINT FAILED') ||
      e.message.toUpperCase().includes('DUPLICATE KEY VALUE')
    );
  }
  return false;
}
