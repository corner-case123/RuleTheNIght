// Second paraphrase corpus (127 texts): the parser alone must produce the exact rule, with no fallback needed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRuleText } from '../src/compiler.ts';
import { PARAPHRASES, PARAPHRASES_HARD, PARAPHRASES_MEANING, PARAPHRASES_STRUCT } from './paraphrases.ts';

for (const [group, list] of [['keyword', PARAPHRASES], ['hard form', PARAPHRASES_HARD], ['meaning wording', PARAPHRASES_MEANING], ['structure', PARAPHRASES_STRUCT]] as const) {
  list.forEach((c, i) => {
    test(`paraphrase ${group} #${i + 1}: ${c.text.slice(0, 70)}`, () => {
      const p = parseRuleText(c.text);
      assert.deepEqual(p.when, c.when);
      assert.deepEqual([p.then.decision, p.then.reason, p.then.freeze, p.stop], [c.decision, c.reason, c.freeze, c.stop]);
      assert.deepEqual(p.issues, [], 'parser should be confident');
    });
  });
}
