import { AppConfig } from '../../config';
import { PostgresDbAdapter } from './pgAdapter';
import { SqliteDbAdapter } from './sqliteAdapter';
import { DbAdapter } from './types';

export * from './types';

export async function createDbAdapter(config: AppConfig): Promise<DbAdapter> {
  const adapter: DbAdapter = config.databaseUrl
    ? new PostgresDbAdapter(config.databaseUrl)
    : new SqliteDbAdapter(config.sqlitePath);
  await adapter.init();
  return adapter;
}
