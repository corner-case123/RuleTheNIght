// Load + correctness stress: runs every scenario night (and Night 0) K times concurrently against a URL,
// each copy with its own session ids, and reports field mismatches and request latency.
//   node tools/stress.ts [baseUrl=http://localhost:8080] [copies=20]
import fs from 'node:fs';
import { SCENARIOS, withSuffix } from '../test/scenarios.ts';
import { replayNight, httpSender, type Night } from './replay.ts';

const base = process.argv[2] ?? 'http://localhost:8080';
const copies = Number(process.argv[3] ?? 20);
const night0: Night = JSON.parse(fs.readFileSync(new URL('../Night_Watch_Night_0.json', import.meta.url), 'utf8'));

const lat: number[] = [];
const send = httpSender(base);
const timed = async (raw: string) => { const t = performance.now(); const r = await send(raw); lat.push(performance.now() - t); return r; };

const runs: Promise<{ checks: number; failures: string[] }>[] = [];
const tag = Date.now().toString(36);
for (let k = 0; k < copies; k++) {
  for (const n of [...SCENARIOS, night0]) runs.push(replayNight(withSuffix(n, `-${tag}-${k}`), timed));
}
const t0 = Date.now();
const res = await Promise.all(runs);
const failures = res.flatMap((r) => r.failures);
const checks = res.reduce((a, r) => a + r.checks, 0);
lat.sort((a, b) => a - b);
const p = (q: number) => lat[Math.min(lat.length - 1, Math.floor(q * lat.length))].toFixed(1);
console.log(`nights=${runs.length} deliveries=${checks} wall=${Date.now() - t0}ms mismatches=${failures.length}`);
console.log(`latency ms: p50=${p(0.5)} p90=${p(0.9)} p99=${p(0.99)} max=${lat[lat.length - 1].toFixed(1)} (includes deliberate 1.5 s gap waits)`);
for (const f of failures.slice(0, 20)) console.log('FAIL', f);
process.exit(failures.length ? 1 : 0);
