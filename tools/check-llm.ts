// Live check of the Gemini fallback (needs GEMINI_API_KEYS; run with: node --env-file=.env tools/check-llm.ts [n]).
// 1. Which parser test texts would trigger the fallback (should be only the deliberate "undefined" ones).
// 2. Sends n known texts straight to Gemini and compares its validated answer with the expected tree.
// Prints key numbers and states only, never the keys.

import { configureLlmFromEnv, configureLlm, llmCompile, llmStatus, resetLlmCache } from '../src/llm.ts';
import { parseRuleText } from '../src/compiler.ts';
import fs from 'node:fs';

const { COMPILER_CASES, FEATURE_PHRASES } = JSON.parse(fs.readFileSync(new URL('../test/fixtures/compiler-cases.json', import.meta.url), 'utf8'));

configureLlmFromEnv();
configureLlm({ cachePath: '' });
const n = Number(process.argv[2] ?? 6);

const ALL = [...COMPILER_CASES, ...(FEATURE_PHRASES ?? []).filter((c: any) => c.text)];
const flagged = ALL.filter((c: any) => (parseRuleText(c.text).issues ?? []).length > 0);
console.log(`parser issues on ${flagged.length}/${ALL.length} test texts:`);
for (const c of flagged as any[]) console.log(`  - ${c.name}: ${parseRuleText(c.text).issues!.join('; ')}`);

const strip = (x: any): any => JSON.parse(JSON.stringify(x, (_k, v) => (typeof v === 'string' && /^(unknown|undefined):/.test(v) ? 'unknown' : v)));
let agree = 0;
const sample = (COMPILER_CASES as any[]).filter((c) => c.when !== 'ANY').slice(0, n);
for (const c of sample) {
  resetLlmCache();
  const t0 = Date.now();
  const got = await llmCompile(c.text);
  const ms = Date.now() - t0;
  const exp = c.when === 'UNKNOWN' ? null : c.when;
  const ok = got && (exp ? JSON.stringify(strip(got.when)) === JSON.stringify(exp) : JSON.stringify(got.when).includes('unknown'))
    && got.then.decision === c.then.decision && got.then.reason === c.then.reason && got.stop === c.stop;
  if (ok) agree++;
  console.log(`${ok ? 'MATCH ' : 'DIFFER'} ${String(ms).padStart(5)}ms  ${c.name}${ok ? '' : '\n   got: ' + JSON.stringify(got)}`);
}
console.log(`\nGemini agreed with the expected rule on ${agree}/${sample.length} texts`);
console.log(JSON.stringify(llmStatus(), null, 1));
