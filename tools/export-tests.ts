// Writes every custom test night and every compiler case to test/fixtures/ as plain JSON,
// so they can be inspected or replayed (node tools/replay.ts test/fixtures/S2-ledger.json <url> --fresh-session).
import fs from 'node:fs';
import { SCENARIOS } from '../test/scenarios.ts';
const dir = new URL('../test/fixtures/', import.meta.url);
fs.mkdirSync(dir, { recursive: true });
for (const n of SCENARIOS) fs.writeFileSync(new URL(`${n.night}.json`, dir), JSON.stringify(n, null, 1));
const { COMPILER_CASES } = await import('../test/compiler.test.ts');
const { FEATURE_PHRASES } = await import('../test/compiler-features.test.ts');
fs.writeFileSync(new URL('compiler-cases.json', dir), JSON.stringify({ COMPILER_CASES, FEATURE_PHRASES }, null, 1));
const { PARAPHRASES, PARAPHRASES_HARD, PARAPHRASES_MEANING, PARAPHRASES_STRUCT } = await import('../test/paraphrases.ts');
fs.writeFileSync(new URL('paraphrases.json', dir), JSON.stringify({ PARAPHRASES, PARAPHRASES_HARD, PARAPHRASES_MEANING, PARAPHRASES_STRUCT }, null, 1));
console.log(`wrote ${SCENARIOS.length} nights + compiler cases to test/fixtures/`);
