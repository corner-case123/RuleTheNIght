// Runs every scenario night in-process through the real request handler (same code path as HTTP).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SCENARIOS } from './scenarios.ts';
import { replayNight } from '../tools/replay.ts';
import { handleDecide } from '../src/server.ts';

const inProcess = async (raw: string) => handleDecide(raw);

for (const night of SCENARIOS) {
  test(`scenario ${night.night}`, async () => {
    const { failures } = await replayNight(night, inProcess);
    assert.deepEqual(failures, []);
  });
}

test('Night 0 (public file)', async () => {
  const fs = await import('node:fs');
  const n = JSON.parse(fs.readFileSync(new URL('../Night_Watch_Night_0.json', import.meta.url), 'utf8'));
  const { failures } = await replayNight(n, inProcess, '-unit');
  assert.deepEqual(failures, []);
});
