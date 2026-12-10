// Gemini fallback, tested offline with a mock transport: validation, serial key rotation, and a night that waits
// for the fallback in seq order.

import test from 'node:test';
import assert from 'node:assert/strict';
import { configureLlm, llmCompile, llmStatus, resetLlmCache, validateLlmRule } from '../src/llm.ts';
import { handleDecide } from '../src/server.ts';

const ok = (rule: unknown) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(rule) }] } }] }), { status: 200 });
const err = (status: number, extra: any = {}) => new Response(JSON.stringify({ error: { status: 'X', message: 'mock', ...extra } }), { status });

const TEXT = 'Decline it as card testing when the account has made 3 or more card payments with the same card in the 10 minutes before this one, and don\'t check any further rules.';
const GOOD = { when: { fact: 'f.card_count_10m', op: 'gte', value: 3 }, decision: 'DECLINE', reason: 'CARD_TESTING', freeze: false, stop: true };

test('validator: accepts a rule backed by the table and the text', () => {
  const r = validateLlmRule(GOOD, TEXT);
  assert.deepEqual(r, { when: GOOD.when, then: { decision: 'DECLINE', reason: 'CARD_TESTING', freeze: false }, stop: true });
});

test('validator: rejects invented facts, windows, numbers and strings', () => {
  const t = 'Hold it as mule activity if the customer has failed to log in 2 or more times in the 50 minutes before this event and the memo is "gift", and keep checking the rest.';
  const base = { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false, stop: false };
  assert.equal(validateLlmRule({ ...base, when: { fact: 'f.failed_logins_45m', op: 'gte', value: 2 } }, t), null, 'nearest window');
  assert.equal(validateLlmRule({ ...base, when: { fact: 'f.risk_score', op: 'gte', value: 2 } }, t), null, 'invented fact');
  assert.equal(validateLlmRule({ ...base, when: { fact: 'event.amount', op: 'gte', value: 7 } }, t), null, 'number not in text');
  assert.equal(validateLlmRule({ ...base, when: { fact: 'event.memo', op: 'eq', value: 'Gift' } }, t), null, 'string not quoted in text');
  assert.equal(validateLlmRule({ ...base, decision: 'BLOCK', when: { all: [] } }, t), null, 'bad decision');
  const u = validateLlmRule({ ...base, when: { all: [{ fact: 'unknown', op: 'gte', value: 2 }, { fact: 'event.memo', op: 'eq', value: 'gift' }] } }, t);
  assert.deepEqual(u?.when, { all: [{ fact: 'unknown:llm', op: 'gte', value: 2 }, { fact: 'event.memo', op: 'eq', value: 'gift' }] });
});

test('rotation: keys are used serially; a failing key hands over to the next and the next call starts there', async () => {
  const seen: string[] = [];
  configureLlm({
    keys: ['k1', 'k2', 'k3'], cachePath: '', budgetMs: 3000,
    fetchImpl: (async (_url: any, init: any) => {
      const k = init.headers['x-goog-api-key'];
      seen.push(k);
      if (k === 'k1') return err(403);
      if (k === 'k2') return err(429, { details: [{ retryDelay: '30s' }] });
      return ok(GOOD);
    }) as any,
  });
  resetLlmCache();
  const r = await llmCompile(TEXT);
  assert.equal(r?.then.reason, 'CARD_TESTING');
  assert.deepEqual(seen.slice(0, 2), ['k1', 'k2']);
  assert.equal(seen.at(-1), 'k3');
  const st = llmStatus();
  assert.equal(st.keys[0].state, 'disabled');
  assert.equal(st.current_key, 3);
  seen.length = 0;
  resetLlmCache();
  await llmCompile(TEXT.replace('3 or more', '4 or more').replace('"value":3', ''));
  assert.equal(seen[0], 'k3', 'next call starts with the key that last worked');
  assert.ok(!JSON.stringify(st).includes('k1'), 'status never contains a key');
});

test('night: an unreadable rule waits for the fallback, later events keep their order and use its rule', async () => {
  const text = 'Decline it as mule activity and freeze the account when the payment glows with a frobnication of 15000 or more, and don\'t check any further rules.';
  configureLlm({
    keys: ['k1'], cachePath: '', budgetMs: 3000,
    fetchImpl: (async () => {
      await new Promise((r) => setTimeout(r, 300));
      return ok({ when: { fact: 'event.amount', op: 'gte', value: 15000 }, decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: true, stop: true });
    }) as any,
  });
  resetLlmCache();
  const sid = 'LLM-' + Date.now();
  const start = {
    session_id: sid, seq: 1, type: 'SESSION_START', ts: '2026-12-10T22:30:00+06:00', received_at: '2026-12-10T22:30:00+06:00',
    config: { night_start: '2026-12-10T22:30:00+06:00', night_end: '2026-12-11T04:00:00+06:00', hold_capacity_per_hour: 5, gap_timeout_ms: 1500,
      accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 80000 }],
      rules: { version: 'R-1', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [{ id: 'R-X', priority: 1, enabled: true, text }] } },
  };
  const tr = (seq: number, amount: number) => ({
    session_id: sid, seq, type: 'TRANSFER', ts: `2026-12-10T22:4${seq}:00+06:00`, received_at: `2026-12-10T22:4${seq}:00+06:00`,
    customer: { id: 'C-1', segment: 'SALARIED', age_band: '26-35', avg_monthly_out: 30000, home_geo: 'Rajshahi', account_age_days: 100, last_active_days: 1 },
    account_id: 'A-1', rail: 'NPSB', device_id: 'D-1', geo: 'Dhaka', counterparty: { account_id: 'X-1', bank: 'B', name: 'N', first_seen: null }, amount, memo: null,
  });
  const t0 = Date.now();
  const r1 = await handleDecide(JSON.stringify(start));
  assert.equal(r1.body.decision, 'ACK');
  // seq 3 arrives before seq 2; both wait for the rules, then run in order.
  const [r3, r2] = await Promise.all([handleDecide(JSON.stringify(tr(3, 20000))), handleDecide(JSON.stringify(tr(2, 1000)))]);
  assert.ok(Date.now() - t0 >= 250, 'events waited for the fallback');
  assert.equal(r2.body.decision, 'APPROVE');
  assert.equal(r2.body.balance_after, 79000);
  assert.equal(r3.body.decision, 'DECLINE');
  assert.deepEqual(r3.body.reason_codes, ['MULE_ACTIVITY']);
  assert.deepEqual(r3.body.actions, [{ type: 'FREEZE', account_id: 'A-1' }]);
  assert.deepEqual(r3.body.matched_rules, ['R-X']);
  configureLlm({ keys: [] });
});

test('night: with no usable key the parser result is used and nothing waits long', async () => {
  configureLlm({ keys: ['k1'], cachePath: '', budgetMs: 1500, fetchImpl: (async () => err(403)) as any });
  resetLlmCache();
  const r = await llmCompile('Hold it as mule activity if the zorp level is 3 or more, and keep checking the rest.');
  assert.equal(r, null);
  configureLlm({ keys: [] });
});

test('watchdog: a fallback call that never settles cannot hold a night beyond the budget', async () => {
  configureLlm({ keys: ['k1'], cachePath: '', budgetMs: 1000, attemptMs: 1000, fetchImpl: (() => new Promise(() => {})) as any });
  resetLlmCache();
  const sid = 'WD-' + Date.now();
  const ts = '2026-12-10T22:30:00+06:00';
  const start = { session_id: sid, seq: 1, type: 'SESSION_START', ts, received_at: ts,
    config: { night_start: ts, night_end: '2026-12-11T04:00:00+06:00', hold_capacity_per_hour: 5, gap_timeout_ms: 1500,
      accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 5000 }],
      rules: { version: 'R-1', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [{ id: 'R-Z', priority: 1, enabled: true, text: 'Decline it as mule activity if the zorp level is 3 or more, and don\'t check any further rules.' }] } } };
  const bill = { session_id: sid, seq: 2, type: 'BILL_PAY', ts: '2026-12-10T22:31:00+06:00', received_at: '2026-12-10T22:31:00+06:00',
    customer: { id: 'C-1', segment: 'GENERAL', age_band: '26-35', avg_monthly_out: 1000, home_geo: 'Dhaka', account_age_days: 10, last_active_days: 1 },
    account_id: 'A-1', amount: 100, biller_category: 'GAS' };
  const t0 = Date.now();
  await handleDecide(JSON.stringify(start));
  const r = await handleDecide(JSON.stringify(bill));
  const waited = Date.now() - t0;
  assert.equal(r.body.decision, 'APPROVE');        // parser result: the unknown clause reads as missing
  assert.ok(waited >= 2000 && waited < 3500, `released by the watchdog after ${waited} ms`);
  configureLlm({ keys: [], budgetMs: 6000, attemptMs: 3500 });
});

test('merge: when only an outcome word was unclear, the parser keeps its condition', async () => {
  const text = 'If the amount is 50000 Taka or more, decline it as mule activity.';   // stop/continue not said
  configureLlm({ keys: ['k1'], cachePath: '', budgetMs: 2000,
    fetchImpl: (async () => ok({ when: { fact: 'event.amount', op: 'gt', value: 50000 }, decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: false, stop: true })) as any });
  resetLlmCache();
  await llmCompile(text);
  const { compileRuleset } = await import('../src/compiler.ts');
  const rs = compileRuleset({ version: 'v', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [{ id: 'R', priority: 1, enabled: true, text }] });
  assert.deepEqual(rs.rules[0].when, { fact: 'event.amount', op: 'gte', value: 50000 });
  assert.equal(rs.rules[0].stop, true);
  configureLlm({ keys: [] });
});
