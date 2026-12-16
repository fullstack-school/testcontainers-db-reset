// Times each reset per test: what before() and after() cost around one realistic test (a customer and
// an order through the HTTP API). Writes results/reset-times.json and prints a table.
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import type { Db } from '../src/app.ts';
import { migrate, seed } from '../src/db.ts';
import { call } from '../src/http.ts';
import { IMAGE, startPostgres } from '../src/postgres.ts';
import { RESETS, type Reset, template } from '../src/resets.ts';

const RUNS = Number(process.env.RUNS ?? 200);
const CONTAINER_RUNS = Number(process.env.CONTAINER_RUNS ?? 10);
const WARMUP = 5;

async function aTest(db: Db, n: number): Promise<void> {
  const customer = await call(db, 'POST', '/customers', { email: `bench-${n}@example.com` });
  const res = await call(db, 'POST', '/orders', {
    customerId: customer.body.id,
    items: [{ productId: 1 + (n % 1000), quantity: 1 }],
  });
  if (res.status !== 201) throw new Error(`POST /orders answered ${res.status}`);
}

const stats = (ms: number[]) => {
  const s = [...ms].sort((a, b) => a - b);
  const at = (p: number) => s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
  return { runs: s.length, median: at(0.5), p95: at(0.95), min: s[0], max: s[s.length - 1] };
};

// Reset time = before() + after(); the test in between isn't counted.
async function timeReset(reset: Reset, runs: number, offset = 0): Promise<number[]> {
  const times: number[] = [];
  for (let i = 0; i < WARMUP + runs; i++) {
    const t0 = performance.now();
    const db = await reset.before();
    const t1 = performance.now();
    await aTest(db, offset + i);
    const t2 = performance.now();
    await reset.after();
    const t3 = performance.now();
    if (i >= WARMUP) times.push(t1 - t0 + (t3 - t2));
  }
  return times;
}

const results: {
  name: string;
  runs: number;
  median: number;
  p95: number;
  min: number;
  max: number;
}[] = [];

for (const factory of RESETS) {
  const container = await startPostgres();
  const reset = factory();
  await reset.prepare(container);
  results.push({ name: reset.name, ...stats(await timeReset(reset, RUNS)) });
  await reset.close();
  await container.stop();
}

// Four test files at once, each with its own database per test from the template.
{
  const container = await startPostgres();
  const files = [template(), template(), template(), template()];
  await files[0].prepare(container);
  for (const f of files.slice(1)) await f.prepare(container, false);
  const all = await Promise.all(files.map((f, i) => timeReset(f, RUNS / 4, i * 10_000)));
  results.push({ name: 'database from template, 4 files at once', ...stats(all.flat()) });
  for (const f of files) await f.close();
  await container.stop();
}

// A new container for every test: start, schema, seed, connect, test, stop.
{
  const times: number[] = [];
  for (let i = 0; i < CONTAINER_RUNS; i++) {
    const t0 = performance.now();
    const container = await startPostgres();
    const pool = new pg.Pool({ connectionString: container.getConnectionUri() });
    await migrate(pool);
    await seed(pool);
    const t1 = performance.now();
    await aTest(pool, i);
    const t2 = performance.now();
    await pool.end();
    await container.stop();
    times.push(t1 - t0 + (performance.now() - t2));
  }
  results.push({ name: 'new container per test', ...stats(times) });
}

const machine = {
  date: new Date().toISOString(),
  cpu: os.cpus()[0]?.model,
  cpus: os.cpus().length,
  memoryGB: Math.round(os.totalmem() / 2 ** 30),
  os: `${os.type()} ${os.release()}`,
  runner: process.env.ImageOS ? `${process.env.ImageOS} ${process.env.ImageVersion}` : undefined,
  node: process.version,
  image: IMAGE,
};
await mkdir('results', { recursive: true });
await writeFile('results/reset-times.json', `${JSON.stringify({ machine, results }, null, 2)}\n`);

const width = Math.max(...results.map((r) => r.name.length));
console.log(`${'reset'.padEnd(width)}  median ms    p95 ms   runs`);
for (const r of results) {
  console.log(
    `${r.name.padEnd(width)}  ${r.median.toFixed(1).padStart(9)}  ${r.p95.toFixed(1).padStart(8)}  ${String(r.runs).padStart(5)}`,
  );
}
console.log(JSON.stringify(machine));
