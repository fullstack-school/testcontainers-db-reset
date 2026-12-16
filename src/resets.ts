import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import type { Db } from './app.ts';
import { migrate, seed } from './db.ts';

/** One way to give every test a clean database. */
export interface Reset {
  name: string;
  /**
   * Once, after the container starts: the schema, the seed, any snapshot. A second test file sharing the
   * container passes first = false and only connects.
   */
  prepare(container: StartedPostgreSqlContainer, first?: boolean): Promise<void>;
  /** Before each test: reset, then hand back what the app and the test query. */
  before(): Promise<Db>;
  /** After each test. */
  after(): Promise<void>;
  close(): Promise<void>;
}

async function setUp(db: pg.Pool): Promise<void> {
  await migrate(db);
  await seed(db);
}

let databases = 0;

function uri(container: StartedPostgreSqlContainer, database = container.getDatabase()): string {
  const url = new URL(container.getConnectionUri());
  url.pathname = `/${database}`;
  return url.toString();
}

// #region rollback
// Every query the app makes goes through one client, inside a transaction the test rolls back.
function oneClient(client: pg.PoolClient, rewrite = (sql: string) => sql): Db {
  const query = ((text: string | pg.QueryConfig, values?: unknown[]) =>
    typeof text === 'string'
      ? client.query(rewrite(text), values)
      : client.query(text, values)) as pg.PoolClient['query'];
  const shared = { query, release: () => {} } as unknown as pg.PoolClient;
  return { query, connect: async () => shared } as unknown as Db;
}

export function rollback(): Reset {
  let pool: pg.Pool;
  let client: pg.PoolClient;
  return {
    name: 'rollback',
    async prepare(container, first = true) {
      pool = new pg.Pool({ connectionString: uri(container) });
      if (first) await setUp(pool);
    },
    async before() {
      client = await pool.connect();
      await client.query('BEGIN');
      return oneClient(client);
    },
    async after() {
      await client.query('ROLLBACK');
      client.release();
    },
    close: () => pool.end(),
  };
}
// #endregion rollback

// #region savepoints
// The app's own BEGIN, COMMIT and ROLLBACK become a savepoint inside the test's transaction.
const toSavepoint = (sql: string): string => {
  const statement = sql.trim().toUpperCase();
  if (statement === 'BEGIN') return 'SAVEPOINT app';
  if (statement === 'COMMIT') return 'RELEASE SAVEPOINT app';
  if (statement === 'ROLLBACK') return 'ROLLBACK TO SAVEPOINT app';
  return sql;
};
// #endregion savepoints

export function rollbackSavepoints(): Reset {
  let client: pg.PoolClient;
  let pool: pg.Pool;
  return {
    name: 'rollback + savepoints',
    async prepare(container, first = true) {
      pool = new pg.Pool({ connectionString: uri(container) });
      if (first) await setUp(pool);
    },
    async before() {
      client = await pool.connect();
      await client.query('BEGIN');
      return oneClient(client, toSavepoint);
    },
    async after() {
      await client.query('ROLLBACK');
      client.release();
    },
    close: () => pool.end(),
  };
}

// #region truncate
// The tables tests write to. The seed tables (categories, products) are left as they are.
export const WRITTEN = ['customers', 'orders', 'order_items'];

export function truncate(): Reset {
  let pool: pg.Pool;
  return {
    name: 'TRUNCATE',
    async prepare(container, first = true) {
      pool = new pg.Pool({ connectionString: uri(container) });
      if (first) await setUp(pool);
    },
    async before() {
      await pool.query(`TRUNCATE ${WRITTEN.join(', ')} RESTART IDENTITY CASCADE`);
      return pool;
    },
    async after() {},
    close: () => pool.end(),
  };
}
// #endregion truncate

// #region truncateReseed
// Every table, then the seed again: products get their stock back.
export function truncateReseed(): Reset {
  let pool: pg.Pool;
  return {
    name: 'TRUNCATE + re-seed',
    async prepare(container, first = true) {
      pool = new pg.Pool({ connectionString: uri(container) });
      if (first) await setUp(pool);
    },
    async before() {
      const { rows } = await pool.query<{ tables: string }>(
        `SELECT string_agg(format('%I', tablename), ', ') AS tables
         FROM pg_tables WHERE schemaname = 'public'`,
      );
      await pool.query(`TRUNCATE ${rows[0].tables} RESTART IDENTITY CASCADE`);
      await seed(pool);
      return pool;
    },
    async after() {},
    close: () => pool.end(),
  };
}
// #endregion truncateReseed

// #region snapshot
// The module's own snapshot: taken once after the seed, restored before every test.
export function snapshot(): Reset {
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool | undefined;
  return {
    name: 'restoreSnapshot',
    async prepare(started, first = true) {
      container = started;
      const setup = new pg.Pool({ connectionString: uri(container) });
      if (first) await setUp(setup);
      await setup.end(); // no open connections while the snapshot is taken
      if (first) await container.snapshot();
    },
    async before() {
      await container.restoreSnapshot(); // DROP DATABASE ... WITH (FORCE), then CREATE ... TEMPLATE
      pool = new pg.Pool({ connectionString: uri(container) });
      // A restore elsewhere terminates this pool's connections (57P01). Without a listener, an idle
      // client's 'error' event is unhandled and the test process exits.
      pool.on('error', (err: Error & { code?: string }) => {
        if (err.code !== '57P01') throw err;
      });
      return pool;
    },
    async after() {
      await pool?.end(); // close before the next restore drops the database under it
      pool = undefined;
    },
    close: async () => {
      await pool?.end();
    },
  };
}
// #endregion snapshot

// #region template
// A new database per test, copied from a seeded template over the driver: no docker exec.
export function template(): Reset {
  let admin: pg.Client;
  let container: StartedPostgreSqlContainer;
  let pool: pg.Pool | undefined;
  let database = '';
  return {
    name: 'database from template',
    async prepare(started, first = true) {
      container = started;
      const setup = new pg.Pool({ connectionString: uri(container) });
      if (first) await setUp(setup);
      await setup.end();
      admin = new pg.Client({ connectionString: uri(container, 'postgres') });
      await admin.connect();
      if (first) {
        await admin.query(`CREATE DATABASE shop_template TEMPLATE ${container.getDatabase()}`);
      }
    },
    async before() {
      database = `test_${process.pid}_${++databases}`;
      await admin.query(`CREATE DATABASE ${database} TEMPLATE shop_template`);
      pool = new pg.Pool({ connectionString: uri(container, database) });
      return pool;
    },
    async after() {
      await pool?.end();
      pool = undefined;
      await admin.query(`DROP DATABASE ${database}`);
    },
    close: async () => {
      await pool?.end();
      await admin.end();
    },
  };
}
// #endregion template

export const RESETS = [rollback, rollbackSavepoints, truncate, truncateReseed, snapshot, template];
