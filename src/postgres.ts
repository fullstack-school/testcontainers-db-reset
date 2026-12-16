import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';

export const IMAGE = 'postgres:19-alpine';

// #region start
export function startPostgres(): Promise<StartedPostgreSqlContainer> {
  // The module's default database is "test": snapshots refuse the "postgres" database.
  return new PostgreSqlContainer(IMAGE).start();
}
// #endregion start
