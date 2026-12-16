import { CASES } from './cases.ts';
import { startPostgres } from './postgres.ts';
import { RESETS, type Reset } from './resets.ts';

/** Runs every case under one reset, each on its own seeded container. */
export async function isolation(factory: () => Reset): Promise<boolean[]> {
  const container = await startPostgres();
  const reset = factory();
  try {
    await reset.prepare(container);
    const results: boolean[] = [];
    for (const c of CASES) results.push(await c.run(reset, container, factory));
    return results;
  } finally {
    await reset.close();
    await container.stop();
  }
}

// The results the tests hold the code to, in CASES order.
export const EXPECTED: Record<string, boolean[]> = {
  rollback: [true, false, false, false, true],
  'rollback + savepoints': [true, true, true, false, true],
  TRUNCATE: [true, true, false, true, false],
  'TRUNCATE + re-seed': [true, true, true, true, false],
  restoreSnapshot: [true, true, true, true, false],
  'database from template': [true, true, true, true, true],
};

export async function printMatrix(): Promise<void> {
  const width = Math.max(...RESETS.map((f) => f().name.length));
  console.log(`${''.padEnd(width)}  ${CASES.map((_, i) => `case ${i + 1}`).join('  ')}`);
  for (const factory of RESETS) {
    const row = await isolation(factory);
    const cells = row.map((clean) => (clean ? '  ✔   ' : '  ✖   ')).join('  ');
    console.log(`${factory().name.padEnd(width)}  ${cells}`);
  }
  CASES.forEach((c, i) => {
    console.log(`case ${i + 1}: ${c.name}`);
  });
}
