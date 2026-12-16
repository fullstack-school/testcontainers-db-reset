# testcontainers-db-reset

[![ci](https://github.com/fullstack-school/testcontainers-db-reset/actions/workflows/ci.yml/badge.svg)](https://github.com/fullstack-school/testcontainers-db-reset/actions/workflows/ci.yml) [![Node 24.7+](https://img.shields.io/badge/node-24.7%2B-2f6f4f)](https://nodejs.org) [![Article](https://img.shields.io/badge/article-fullstack.school-2f6f4f)](https://fullstack.school/testcontainers-reset-database-between-tests/) [![Open in Codespaces](https://img.shields.io/badge/open_in-Codespaces-24292f?logo=github&logoColor=white)](https://codespaces.new/fullstack-school/testcontainers-db-reset)

Six ways to reset a Testcontainers Postgres database between tests in Node, each timed per test and checked against five ways a test can leak into the next one, including an order route Claude Code wrote with its own transaction.

```console
$ npm run bench
reset                                    median ms    p95 ms   runs
rollback                                       0.4       0.5    200
rollback + savepoints                          0.3       0.4    200
TRUNCATE                                       3.1       3.8    200
TRUNCATE + re-seed                            22.6      27.6    200
restoreSnapshot                              102.0     109.1    200
database from template                        34.3     130.9    200
database from template, 4 files at once      123.2     206.2    200
new container per test                      1843.4    1897.6     10
```

## What it shows

Measured on 16 December 2026 on GitHub's ubuntu-24.04 runner (image 20261129.29.1, 4 vCPUs, 16 GB), Node 24.22.3, Docker 28.0.4, `postgres:19-alpine`, `@testcontainers/postgresql` 12.2.3. The bench ran on three runners at once; the table above is the middle one (AMD EPYC 9V45), and all three are in [`results/`](results). The article is [How to reset the database between tests with Testcontainers](https://fullstack.school/testcontainers-reset-database-between-tests/).

- A per-test rollback costs under a millisecond, and it leaks: the `POST /orders` route takes its own client and runs `BEGIN` ... `COMMIT`, so its `COMMIT` ends the test's transaction and the order is still there in the next test. Four Claude Code subagents given the same plain prompt all wrote the route that way ([`agent/`](agent)).
- `TRUNCATE ... RESTART IDENTITY` on the tables tests write took 1.8 to 4.6 ms, but the stock the order took off a seeded product stayed off. Truncating every table and seeding again took 13.0 to 35.0 ms and leaked nothing in a serial suite.
- `restoreSnapshot()` took 66.3 to 136.5 ms, three to four and a half times a `CREATE DATABASE ... TEMPLATE` per test over the driver (14.6 to 38.2 ms), which does the same copy without `docker exec`. Only the database per test kept two test files sharing one container apart.

<!-- run compare -->
```console
$ npm run matrix
…
                        case 1  case 2  case 3  case 4  case 5
rollback                  ✔       ✖       ✖       ✖       ✔   
rollback + savepoints     ✔       ✔       ✔       ✖       ✔   
TRUNCATE                  ✔       ✔       ✖       ✔       ✖   
TRUNCATE + re-seed        ✔       ✔       ✔       ✔       ✖   
restoreSnapshot           ✔       ✔       ✔       ✔       ✖   
database from template    ✔       ✔       ✔       ✔       ✔   
case 1: a plain INSERT
case 2: the route's own transaction
case 3: stock on a seeded product
case 4: ids start at 1
case 5: a parallel test file
```

## Run it

Needs Node 24.7 or later and Docker (Codespaces has both).

```bash
git clone https://github.com/fullstack-school/testcontainers-db-reset.git && cd testcontainers-db-reset
npm install
npm test          # the isolation matrix and the snapshot tests, about a minute
npm run bench     # every reset 200 times, about two minutes; RUNS=50 is quicker
```

## Use it in your project

Before each test, truncate every table in one statement and put the seed back. It doesn't care what the code under test does with transactions or connections:

<!-- include: src/resets.ts#truncateReseed -->
```ts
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
```

If your test files share one container and run in parallel (the default in `node --test` and Vitest), give each test its own database from a template instead: see `template()` in [`src/resets.ts`](src/resets.ts).

## How it works

| File | What it does |
|---|---|
| [`src/app.ts`](src/app.ts) | The shop API: `POST /customers`, `GET /products/:id`, and `POST /orders` as Claude Code wrote it |
| [`src/resets.ts`](src/resets.ts) | The six resets, each a `prepare`, `before` and `after` around a test |
| [`src/cases.ts`](src/cases.ts) | The five cases: two tests in a row, and whether the second sees a clean database |
| [`src/matrix.ts`](src/matrix.ts) | Runs every case under every reset, each reset on its own container |
| [`bench/reset-times.ts`](bench/reset-times.ts) | Times `before()` plus `after()` around one order through the API, 200 times per reset |
| [`agent/`](agent) | The prompt and the four routes the subagents wrote |

## What the tests prove

- `test/isolation.test.ts`: each reset gives exactly the row of the matrix above. Rollback leaks the route's order, the stock it took and the ids; TRUNCATE of the written tables leaks the stock; every shared-database reset leaks into a parallel file.
- `test/snapshot.test.ts`: `snapshot()` fails while a connection is open, and drops the snapshot it had first; `restoreSnapshot()` ends every open connection; a pool with no `error` listener crashes the test process when that happens; a restore brings the seeded stock back.

## Limits

- GitHub's runners differ: the same bench took 1.8 to 4.6 ms for TRUNCATE on three of them. The order of the six never changed.
- The seed is 10 categories and 1,000 products. A bigger seed makes re-seeding slower and a template copy a little slower; rollback doesn't care.
- The savepoint rewrite only catches `BEGIN`, `COMMIT` and `ROLLBACK` sent as plain strings on the shared client, and every query runs on one connection, so row locks between connections are never tested.

MIT licence. Questions and corrections: [open an issue](https://github.com/fullstack-school/testcontainers-db-reset/issues).
