import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import pg from 'pg';
import { migrate, seed } from '../src/db.ts';
import { startPostgres } from '../src/postgres.ts';

let container: StartedPostgreSqlContainer;

before(async () => {
  container = await startPostgres();
  const pool = new pg.Pool({ connectionString: container.getConnectionUri() });
  await migrate(pool);
  await seed(pool);
  await pool.end();
  await container.snapshot();
});

after(() => container.stop());

test('snapshot() fails while a connection is open, and drops the snapshot it had', async () => {
  const client = new pg.Client({ connectionString: container.getConnectionUri() });
  await client.connect();
  try {
    await assert.rejects(container.snapshot(), /is being accessed by other users/);
  } finally {
    await client.end();
  }
  // It ran DROP DATABASE IF EXISTS on the old snapshot before its CREATE DATABASE failed.
  const url = new URL(container.getConnectionUri());
  url.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  const { rows } = await admin.query(
    "SELECT count(*)::int AS n FROM pg_database WHERE datname = 'migrated_template'",
  );
  await admin.end();
  assert.equal(rows[0].n, 0);
  await container.snapshot(); // take it again for the tests below
});

test('restoreSnapshot() terminates every open connection to the database', async () => {
  const client = new pg.Client({ connectionString: container.getConnectionUri() });
  await client.connect();
  const errors: string[] = [];
  client.on('error', (err) => errors.push(err.message));
  await container.restoreSnapshot();
  await assert.rejects(client.query('SELECT 1'));
  assert.ok(errors.length > 0, 'the client saw its connection end');
  await client.end().catch(() => {});
});

test('an idle pool with no error listener crashes the test process on restore', async () => {
  const child = spawn(process.execPath, ['test/fixtures/idle-pool.ts'], {
    env: { ...process.env, DATABASE_URL: container.getConnectionUri() },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const exited = once(child, 'exit', { signal: AbortSignal.timeout(30_000) });
  const [ready] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(30_000) });
  assert.match(String(ready), /ready/);
  await container.restoreSnapshot();
  const [code] = await exited;
  assert.equal(code, 1);
  assert.match(stderr, /Unhandled 'error' event/);
});

test('restoreSnapshot() brings back the seeded stock after a test changed it', async () => {
  const pool = new pg.Pool({ connectionString: container.getConnectionUri() });
  await pool.query('UPDATE products SET stock = 0 WHERE id = 1');
  await pool.end();
  await container.restoreSnapshot();
  const fresh = new pg.Pool({ connectionString: container.getConnectionUri() });
  const { rows } = await fresh.query('SELECT stock FROM products WHERE id = 1');
  await fresh.end();
  assert.equal(rows[0].stock, 10);
});
