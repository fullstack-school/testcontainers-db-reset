import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CASES } from '../src/cases.ts';
import { EXPECTED, isolation } from '../src/matrix.ts';
import { RESETS } from '../src/resets.ts';

for (const factory of RESETS) {
  const name = factory().name;
  test(`${name}: ${EXPECTED[name]
    .map((clean, i) => `${clean ? 'isolates' : 'leaks'} ${CASES[i].name}`)
    .join(', ')}`, async () => {
    assert.deepEqual(await isolation(factory), EXPECTED[name]);
  });
}
