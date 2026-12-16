import type { StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import type { Db } from './app.ts';
import { call } from './http.ts';
import type { Reset } from './resets.ts';

/** Runs one test body between the reset's before and after, as a test runner would. */
async function inTest<T>(reset: Reset, body: (db: Db) => Promise<T>): Promise<T> {
  const db = await reset.before();
  try {
    return await body(db);
  } finally {
    await reset.after();
  }
}

async function order(db: Db, email: string, productId: number, quantity: number) {
  const customer = await call(db, 'POST', '/customers', { email });
  if (customer.status !== 201) throw new Error(`POST /customers answered ${customer.status}`);
  const res = await call(db, 'POST', '/orders', {
    customerId: customer.body.id,
    items: [{ productId, quantity }],
  });
  if (res.status !== 201) throw new Error(`POST /orders answered ${res.status}`);
  return res.body;
}

const count = async (db: Db, sql: string, values: unknown[]) =>
  Number((await db.query<{ n: string }>(sql, values)).rows[0].n);

export type Case = {
  name: string;
  /** True when the second test sees a clean database. */
  run(reset: Reset, container: StartedPostgreSqlContainer, another: () => Reset): Promise<boolean>;
};

export const CASES: Case[] = [
  {
    name: 'a plain INSERT',
    async run(reset) {
      await inTest(reset, (db) => call(db, 'POST', '/customers', { email: 'plain@example.com' }));
      return inTest(reset, async (db) => {
        const n = await count(db, 'SELECT count(*) AS n FROM customers WHERE email = $1', [
          'plain@example.com',
        ]);
        return n === 0;
      });
    },
  },
  // #region ownTransaction
  {
    name: "the route's own transaction",
    async run(reset) {
      // Test 1: an order through the agent-written POST /orders.
      await inTest(reset, (db) => order(db, 'tx@example.com', 2, 1));
      // Test 2: is that order gone?
      return inTest(reset, async (db) => {
        const n = await count(
          db,
          `SELECT count(*) AS n FROM orders o JOIN customers c ON c.id = o.customer_id
           WHERE c.email = $1`,
          ['tx@example.com'],
        );
        return n === 0;
      });
    },
  },
  // #endregion ownTransaction
  {
    name: 'stock on a seeded product',
    async run(reset) {
      await inTest(reset, (db) => order(db, 'stock@example.com', 3, 4));
      return inTest(reset, async (db) => {
        const n = await count(db, 'SELECT stock AS n FROM products WHERE id = $1', [3]);
        return n === 10;
      });
    },
  },
  {
    name: 'ids start at 1',
    async run(reset) {
      await inTest(reset, (db) => order(db, 'ids-1@example.com', 4, 1));
      return inTest(reset, async (db) => (await order(db, 'ids-2@example.com', 4, 1)).id === 1);
    },
  },
  {
    name: 'a parallel test file',
    async run(reset, container, another) {
      // A second test file (its own Reset, its own connections) sharing the container.
      const other = another();
      await other.prepare(container, false);
      const db = await reset.before();
      let clean: boolean;
      try {
        await call(db, 'POST', '/customers', { email: 'parallel@example.com' });
        await other.before(); // the other file resets while this test is running
        await other.after();
        clean =
          (await count(db, 'SELECT count(*) AS n FROM customers WHERE email = $1', [
            'parallel@example.com',
          ])) === 1;
      } catch {
        clean = false; // the other file's reset broke this test's connection
      } finally {
        await reset.after().catch(() => {});
        await other.close();
      }
      return clean;
    },
  },
];
