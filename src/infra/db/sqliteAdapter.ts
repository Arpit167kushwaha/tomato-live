import { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { SQLITE_SCHEMA } from './schema';
import { DbAdapter, DbClient, QueryResult } from './types';

function normalizeParam(value: unknown): SQLInputValue {
  if (value === undefined || value === null) return null;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint') {
    return value;
  }
  return JSON.stringify(value);
}

/**
 * Converts Postgres-style "$1, $2" positional placeholders to SQLite "?" placeholders
 * and expands the parameter array accordingly (supporting repeated references like $1 ... $1).
 */
function toSqliteQuery(sql: string, params: unknown[]): { text: string; values: SQLInputValue[] } {
  const values: SQLInputValue[] = [];
  const text = sql.replace(/\$(\d+)/g, (_match, numStr: string) => {
    const index = Number.parseInt(numStr, 10) - 1;
    values.push(normalizeParam(params[index]));
    return '?';
  });
  return { text, values };
}

function isRowReturningQuery(sql: string): boolean {
  const trimmed = sql.trimStart().toUpperCase();
  return (
    trimmed.startsWith('SELECT') ||
    trimmed.startsWith('WITH') ||
    trimmed.includes(' RETURNING ')
  );
}

/**
 * SQLite adapter powered by Node's built-in node:sqlite (zero native compilation).
 * Uses an async mutex around BEGIN IMMEDIATE transactions so concurrent HTTP handlers
 * and dispatch workers execute strictly serialized atomic transactions — matching
 * Postgres SELECT ... FOR UPDATE guarantees.
 */
export class SqliteDbAdapter implements DbAdapter {
  public readonly dialect = 'sqlite' as const;
  private readonly db: DatabaseSync;
  private txChain: Promise<void> = Promise.resolve();

  constructor(sqlitePath: string) {
    this.db = new DatabaseSync(sqlitePath);
  }

  async init(): Promise<void> {
    this.db.exec(SQLITE_SCHEMA);
  }

  forUpdate(): string {
    return '';
  }

  private execQuery<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): QueryResult<T> {
    const { text, values } = toSqliteQuery(sql, params);
    const stmt = this.db.prepare(text);
    if (isRowReturningQuery(text)) {
      const rows = stmt.all(...values) as T[];
      return { rows, rowCount: rows.length };
    }
    const info = stmt.run(...values);
    return {
      rows: [],
      rowCount: Number(info.changes ?? 0),
    };
  }

  async query<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = []
  ): Promise<QueryResult<T>> {
    return this.execQuery<T>(sql, params);
  }

  async withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
    // Serialize transactions inside this Node process so BEGIN IMMEDIATE never hits SQLITE_BUSY.
    let release!: () => void;
    const prev = this.txChain;
    this.txChain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;

    const txClient: DbClient = {
      query: async <R = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
        this.execQuery<R>(sql, params),
      forUpdate: () => '',
    };

    try {
      this.db.exec('BEGIN IMMEDIATE');
      const result = await fn(txClient);
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback errors if transaction was already closed.
      }
      throw err;
    } finally {
      release();
    }
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
