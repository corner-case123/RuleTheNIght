// Gemini fallback for rule texts the deterministic parser could not fully read.
//
// - Used only when the parser reports an issue (an unmapped clause, a missing outcome word).
// - Keys are used serially: the current key is used until it is rate-limited or fails, then the next one.
// - Every answer is validated against the keyword table and the rule text before it is trusted:
//   known facts only, windows and numbers that appear in the text, strings that are quoted in the text
//   or published enum values. Anything else falls back to the parser's result.
// - Results are cached per text (in memory and on disk), so each distinct text costs at most one call
//   and a restart replays identical rules.
// - Keys come only from the environment (GEMINI_API_KEYS, comma-separated). They are never logged.

import fs from 'node:fs';
import path from 'node:path';
import { FEATURES, BUILTINS } from './features.ts';
import type { Cond } from './evaluator.ts';

export interface RuleOut { when: Cond; then: { decision: 'APPROVE' | 'HOLD' | 'DECLINE'; reason: string; freeze: boolean }; stop: boolean }

type FetchFn = typeof fetch;
interface KeyState { key: string; deadUntil: number; lastError: string; ok: number; fail: number }

const cfg = {
  keys: [] as KeyState[],
  models: ['gemini-3.5-flash', 'gemini-3.5-flash-lite'],
  budgetMs: 6000,     // a night waits at most this long for the fallback, so waiting events stay under 8 s
  attemptMs: 3500,    // a slow attempt hands over to the next key/model instead of using the whole budget
  thinking: 'minimal' as string | null,
  fetchImpl: ((...a: Parameters<FetchFn>) => fetch(...a)) as FetchFn,
  cachePath: '',
};
let cur = 0;                                         // serial key pointer
const cooldown = new Map<string, number>();          // `${keyIndex}|${model}` -> until (ms)
const deadModels = new Set<string>();
const cache = new Map<string, RuleOut | null>();     // text -> validated rule (null = model said nothing usable)
const inflight = new Map<string, Promise<RuleOut | null>>();
export const llmStats = { calls: 0, ok: 0, rejected: 0, failed: 0, cacheHits: 0, lastIssue: '' };

export function configureLlm(o: { keys?: string[]; models?: string[]; budgetMs?: number; attemptMs?: number; thinking?: string | null; fetchImpl?: FetchFn; cachePath?: string }): void {
  if (o.keys) { cfg.keys = o.keys.filter(Boolean).map((key) => ({ key, deadUntil: 0, lastError: '', ok: 0, fail: 0 })); cur = 0; cooldown.clear(); }
  if (o.models) cfg.models = o.models.filter(Boolean);
  if (o.budgetMs) cfg.budgetMs = o.budgetMs;
  if (o.attemptMs) cfg.attemptMs = o.attemptMs;
  if (o.thinking !== undefined) cfg.thinking = o.thinking;
  if (o.fetchImpl) cfg.fetchImpl = o.fetchImpl;
  if (o.cachePath !== undefined) cfg.cachePath = o.cachePath;
}

export function configureLlmFromEnv(): void {
  const keys = (process.env.GEMINI_API_KEYS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const models = process.env.GEMINI_MODELS ? process.env.GEMINI_MODELS.split(',').map((s) => s.trim()) : undefined;
  const wal = process.env.WAL_PATH ?? '';
  configureLlm({
    keys, models,
    budgetMs: Number(process.env.LLM_BUDGET_MS) || undefined,
    thinking: process.env.GEMINI_THINKING === 'off' ? null : (process.env.GEMINI_THINKING || undefined),
    cachePath: process.env.LLM_CACHE_PATH ?? (wal ? path.join(path.dirname(wal), 'llm-cache.jsonl') : ''),
  });
  if (keys.length) console.log(`LLM fallback enabled: ${keys.length} key(s), models ${cfg.models.join(', ')}`);
}

export const llmEnabled = (): boolean => cfg.keys.length > 0;
export const llmBudgetMs = (): number => cfg.budgetMs;
export const llmCached = (text: string): RuleOut | null | undefined => cache.get(text);
export function resetLlmCache(): void { cache.clear(); inflight.clear(); }

export function llmStatus(): any {
  const now = Date.now();
  return {
    enabled: llmEnabled(), models: cfg.models.filter((m) => !deadModels.has(m)), current_key: cur + 1, ...llmStats,
    keys: cfg.keys.map((k, i) => ({
      key: i + 1, ok: k.ok, fail: k.fail,
      state: k.deadUntil > now ? 'disabled' : cfg.models.every((m) => (cooldown.get(`${i}|${m}`) ?? 0) > now) ? 'cooling-down' : 'ready',
      last_error: k.lastError,
    })),
    cached_texts: cache.size,
  };
}

export function loadLlmCache(): number {
  if (!cfg.cachePath || !fs.existsSync(cfg.cachePath)) return 0;
  let n = 0;
  for (const line of fs.readFileSync(cfg.cachePath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { const { text, rule } = JSON.parse(line); cache.set(text, rule); n++; } catch { /* torn line */ }
  }
  return n;
}

function persist(text: string, rule: RuleOut | null): void {
  if (!cfg.cachePath) return;
  try {
    fs.mkdirSync(path.dirname(cfg.cachePath), { recursive: true });
    fs.appendFileSync(cfg.cachePath, JSON.stringify({ text, rule }) + '\n');
  } catch (e) { console.error('llm cache write failed', (e as Error).message); }
}

/** Asks Gemini for the rule. Never rejects; resolves null when no trustworthy answer was obtained in time. */
export function llmCompile(text: string): Promise<RuleOut | null> {
  if (cache.has(text)) { llmStats.cacheHits++; return Promise.resolve(cache.get(text)!); }
  const running = inflight.get(text);
  if (running) return running;
  const p = (async () => {
    try {
      const raw = await callWithRotation(text);
      if (raw === undefined) return null;                // no answer at all: do not cache, retry next time
      const rule = raw === null ? null : validateLlmRule(raw, text);
      if (raw !== null && !rule) llmStats.rejected++;
      cache.set(text, rule);
      persist(text, rule);
      return rule;
    } catch (e) {
      llmStats.failed++;
      llmStats.lastIssue = 'internal: ' + (e as Error).message;
      return null;
    } finally {
      inflight.delete(text);
    }
  })();
  inflight.set(text, p);
  return p;
}

// ------------------------------------------------------------------------------------------ transport
async function callWithRotation(text: string): Promise<unknown | null | undefined> {
  const deadline = Date.now() + cfg.budgetMs;
  const n = cfg.keys.length;
  for (let step = 0; step < n; step++) {
    const ki = (cur + step) % n;
    const ks = cfg.keys[ki];
    if (ks.deadUntil > Date.now()) continue;
    for (const model of cfg.models) {
      if (deadModels.has(model)) continue;
      const ck = `${ki}|${model}`;
      if ((cooldown.get(ck) ?? 0) > Date.now()) continue;
      const remaining = deadline - Date.now();
      if (remaining < 700) { note(`time budget used up`); return undefined; }
      llmStats.calls++;
      const r = await attempt(ks.key, model, text, Math.min(remaining, cfg.attemptMs));
      if (r.ok) { ks.ok++; cur = ki; llmStats.ok++; return r.json; }
      ks.fail++;
      ks.lastError = `${model}: ${r.status} ${r.msg}`.slice(0, 200);
      note(`key#${ki + 1} ${ks.lastError}`);
      if (r.status === 404) { deadModels.add(model); continue; }
      if (r.status === 401 || r.status === 403 || (r.status === 400 && /api key/i.test(r.msg))) { ks.deadUntil = Date.now() + 10 * 60_000; break; }
      if (r.status === 429) { cooldown.set(ck, Date.now() + (r.retryMs ?? 60_000)); continue; }
      if (r.status === 400 && /thinking/i.test(r.msg)) { cfg.thinking = null; continue; }
      if (r.status === 0) continue;                                                     // timeout: just try the next one
      if (r.status >= 500) { cooldown.set(ck, Date.now() + 2_000); continue; }        // "high demand" is short-lived
      if (r.status === 200) return null;                 // answered, but not usable JSON
      cooldown.set(ck, Date.now() + 30_000);
    }
  }
  note('no usable key/model right now');
  return undefined;
}

function note(msg: string): void {
  llmStats.lastIssue = msg;
  console.warn('[llm] ' + msg);
}

async function attempt(key: string, model: string, text: string, timeoutMs: number):
  Promise<{ ok: true; json: unknown } | { ok: false; status: number; msg: string; retryMs?: number }> {
  const gen: any = { temperature: 0, responseMimeType: 'application/json' };
  if (cfg.thinking) gen.thinkingConfig = { thinkingLevel: cfg.thinking };
  const body = JSON.stringify({
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: 'Rule text:\n' + text }] }],
    generationConfig: gen,
  });
  try {
    const res = await cfg.fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const txt = await res.text();
    let j: any = null;
    try { j = JSON.parse(txt); } catch { /* not JSON */ }
    if (!res.ok) {
      const msg = j?.error ? `${j.error.status ?? ''} ${String(j.error.message ?? '').slice(0, 140)}` : txt.slice(0, 140);
      const rd = (j?.error?.details ?? []).find((d: any) => d.retryDelay)?.retryDelay;
      return { ok: false, status: res.status, msg, retryMs: rd ? Math.ceil(parseFloat(rd) * 1000) : undefined };
    }
    const parts = j?.candidates?.[0]?.content?.parts ?? [];
    const out = parts.filter((p: any) => !p.thought && typeof p.text === 'string').map((p: any) => p.text).join('').trim();
    const cleaned = out.replace(/^```(?:json)?\s*|\s*```$/g, '');
    try { return { ok: true, json: JSON.parse(cleaned) }; } catch { return { ok: false, status: 200, msg: 'answer was not JSON' }; }
  } catch (e) {
    return { ok: false, status: 0, msg: (e as Error).name === 'TimeoutError' ? `timeout after ${timeoutMs}ms` : (e as Error).message };
  }
}

// ------------------------------------------------------------------------------------------ validation
export const EVENT_FIELDS = new Set([
  'event.type', 'event.amount', 'event.account_id', 'event.customer.id', 'event.customer.segment', 'event.customer.age_band',
  'event.customer.account_age_days', 'event.customer.last_active_days', 'event.customer.avg_monthly_out', 'event.customer.home_geo',
  'event.geo', 'event.device_id', 'event.rail', 'event.memo', 'event.counterparty.account_id', 'event.counterparty.bank',
  'event.counterparty.name', 'event.counterparty.first_seen', 'event.agent_id', 'event.card_id', 'event.merchant.id',
  'event.merchant.category', 'event.merchant.country', 'event.entry_mode', 'event.biller_category', 'event.source',
  'event.source_country', 'event.success', 'event.old_device_id', 'event.new_device_id', 'event.method',
  'event.beneficiary.account_id', 'event.beneficiary.bank', 'event.beneficiary.name', 'event.ref_seq', 'event.verdict',
]);
const ENUMS = new Set([
  'NPSB', 'BEFTN', 'RTGS', 'INTERNAL', 'STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL',
  '18-25', '26-35', '36-45', '46-59', '60+', 'ONLINE', 'POS', 'FRAUD', 'LEGIT',
  'LOGIN', 'DEVICE_CHANGE', 'SIM_SWAP', 'PASSWORD_RESET', 'BENEFICIARY_ADD', 'TRANSFER', 'MFS_CASHOUT', 'CARD_TXN',
  'BILL_PAY', 'SALARY_CREDIT', 'REMITTANCE_IN', 'ANALYST_VERDICT',
]);
const OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains_any', 'is_missing']);
const DECISIONS = new Set(['APPROVE', 'HOLD', 'DECLINE']);
const REASONS = new Set(['ACCOUNT_TAKEOVER', 'MULE_ACTIVITY', 'SOCIAL_ENGINEERING_SCAM', 'CARD_TESTING', 'DORMANT_REACTIVATION', 'NONE']);

/** Returns a trusted rule, or null when anything in the model's answer is not backed by the table and the text. */
export function validateLlmRule(raw: any, text: string): RuleOut | null {
  if (!raw || typeof raw !== 'object') return null;
  const t = text.normalize('NFC').replace(/[“”″]/g, '"');
  const quoted = new Set([...t.matchAll(/"([^"]*)"/g)].map((m) => m[1]));
  const numbers = new Set([...t.matchAll(/-?\d+/g)].map((m) => Number(m[0])));
  const decision = String(raw.decision ?? raw.then?.decision ?? '').toUpperCase();
  const reason = String(raw.reason ?? raw.then?.reason ?? '').toUpperCase();
  const freeze = raw.freeze ?? raw.then?.freeze ?? false;
  if (!DECISIONS.has(decision) || !REASONS.has(reason) || typeof freeze !== 'boolean' || typeof raw.stop !== 'boolean') return null;

  const okScalar = (v: unknown): boolean => {
    if (v === null || typeof v === 'boolean') return true;
    if (typeof v === 'number') return Number.isInteger(v) && numbers.has(v);
    if (typeof v === 'string') return quoted.has(v) || ENUMS.has(v);
    return false;
  };
  const walk = (c: any, depth: number): Cond | null => {
    if (!c || typeof c !== 'object' || depth > 8) return null;
    const keys = Object.keys(c);
    if (keys.length === 1 && Array.isArray(c.all)) { const xs = c.all.map((x: any) => walk(x, depth + 1)); return xs.includes(null) ? null : { all: xs }; }
    if (keys.length === 1 && Array.isArray(c.any)) { const xs = c.any.map((x: any) => walk(x, depth + 1)); return xs.includes(null) ? null : { any: xs }; }
    if (keys.length === 1 && 'not' in c) { const x = walk(c.not, depth + 1); return x ? { not: x } : null; }
    if (typeof c.fact !== 'string' || !OPS.has(c.op)) return null;
    let fact: string = c.fact.trim();
    if (/^unknown\b/i.test(fact)) fact = 'unknown:llm';
    else if (!FEATURES.has(fact) && !BUILTINS.has(fact) && !EVENT_FIELDS.has(fact)) return null;
    const w = /_(\d+)m(?:_inc)?$/.exec(fact);
    if (w && !numbers.has(Number(w[1]))) return null;    // a window the text never said: nearest-match guess
    const v = c.value;
    switch (c.op) {
      case 'is_missing': return { fact, op: 'is_missing' };
      case 'gt': case 'gte': case 'lt': case 'lte':
        return typeof v === 'number' && okScalar(v) ? { fact, op: c.op, value: v } : null;
      case 'in': case 'not_in':
        return Array.isArray(v) && v.every(okScalar) ? { fact, op: c.op, value: v } : null;
      case 'contains_any':
        return Array.isArray(v) && v.every((x) => typeof x === 'string' && okScalar(x)) ? { fact, op: c.op, value: v } : null;
      default:
        return okScalar(v) ? { fact, op: c.op, value: v } : null;
    }
  };
  const when = walk(raw.when, 0);
  if (!when) return null;
  return { when, then: { decision: decision as RuleOut['then']['decision'], reason, freeze: decision === 'DECLINE' && freeze }, stop: raw.stop };
}

// ------------------------------------------------------------------------------------------ prompt
const SYSTEM_PROMPT = String.raw`You translate ONE bank fraud rule, spoken in English, into an exact JSON rule. Output ONLY this JSON object:
{"when": CONDITION, "decision": "APPROVE"|"HOLD"|"DECLINE", "reason": REASON, "freeze": true|false, "stop": true|false}

CONDITION is exactly one of:
  {"fact": KEYWORD, "op": OP, "value": VALUE}
  {"all": [CONDITION, ...]}   (every child true; empty list = true)
  {"any": [CONDITION, ...]}   (at least one child true; empty list = false)
  {"not": CONDITION}

How the desk says each operator (it always uses exactly these forms):
  gte: "X or more", "at least X".  lte: "X or less", "no more than X", "X minutes ago or less".  gt: "more than X".  lt: "less than X".
  eq: "is", "equals", or a plain statement of a true/false fact ("it's a transfer to a payee they have never paid before" = counterparty.is_new eq true; "it is made outside the customer's home city" = txn.geo_is_home eq false).
  neq: "is not equal to", "is something other than".
  in: "is one of" (array, every element in order).  not_in: "is none of" (array).  contains_any: "contains any of these, ignoring case: ..." (array of strings).
  is_missing: "is missing or null" (use "value": null).
  "it is not the case that ..." = {"not": ...} over the whole group it covers.
  Grouping: "both A and B", "all of these: ...", "N things come together: ..." = all.  "either A or B", "any one of these: ..." = any.
  "one of an empty list of values, which is never true" = {"op": "in", "value": []}.  "all of an empty list of conditions are met, which is always true" = {"all": []}.

VALUES: whole numbers exactly as written (keep a minus sign). Text in double quotes is a string, copied exactly (case, spaces, Bangla kept). "the number 1" = 1; "the string "7000"" = "7000"; true / false / null as said.
Plain words for published enum values map to the exact value: rails NPSB, BEFTN, RTGS, INTERNAL; segments STUDENT, SALARIED, BUSINESS, ELDERLY, EXPAT_FAMILY, GENERAL ("elderly customers" = ELDERLY); age bands "18-25", "26-35", "36-45", "46-59", "60+" ("aged 60 or more" = "60+"); entry modes ONLINE, POS ("at a point of sale" = POS); verdicts FRAUD, LEGIT; event types LOGIN, DEVICE_CHANGE, SIM_SWAP, PASSWORD_RESET, BENEFICIARY_ADD, TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY, SALARY_CREDIT, REMITTANCE_IN, ANALYST_VERDICT.

OUTCOME: decision from "approve it" / "hold it (for the analysts)" / "decline it". reason: "as an account takeover" ACCOUNT_TAKEOVER, "as mule activity" MULE_ACTIVITY, "as a social engineering scam" SOCIAL_ENGINEERING_SCAM, "as card testing" CARD_TESTING, "as a dormant reactivation" DORMANT_REACTIVATION, "with no fraud reason" NONE. freeze: true only when "freeze the account" is said. stop: true for "don't check any further rules", false for "keep checking the rest".

KEYWORDS. Every phrase names exactly one of these by its meaning. "Outgoing payments" always means transfers, MFS cash-outs, card payments and bill payments together. "Earlier"/"before this one" = the current event does NOT count unless the keyword says it also counts ("including this one").
Event fields of the current event:
  event.type (event type), event.amount (amount in Taka), event.account_id (customer's own account), event.customer.id, event.customer.segment, event.customer.age_band, event.customer.account_age_days (days since the account was opened), event.customer.last_active_days (days since last active before tonight), event.customer.avg_monthly_out (average monthly outgoing amount), event.customer.home_geo (usual city/district), event.geo (where this event was made), event.device_id, event.rail (transfer rail), event.memo (free text written on the transfer/cash-out), event.counterparty.account_id (payee account), event.counterparty.bank (payee bank), event.counterparty.name (payee name), event.counterparty.first_seen (date first paid this payee), event.agent_id (MFS agent), event.card_id, event.merchant.id, event.merchant.category (what the merchant sells), event.merchant.country, event.entry_mode (ONLINE or POS), event.biller_category (kind of bill), event.source (who paid the salary), event.source_country (where a remittance came from), event.success (whether the login worked), event.old_device_id, event.new_device_id, event.method (how the password was reset), event.beneficiary.account_id, event.beneficiary.bank, event.beneficiary.name, event.ref_seq, event.verdict.
Built-in facts:
  account.balance (what the customer could still spend from the account just before this event), txn.hour (hour on a Dhaka clock, 0-23), txn.geo_is_home (whether the event was made in the customer's home city), txn.amount_pct_of_monthly_avg (amount as a percent of the customer's average monthly outgoing amount), counterparty.is_new (a transfer to a payee this customer has never paid before), counterparty.first_seen_days (how many days ago the customer first paid this payee), counterparty.confirmed_fraud (analysts confirmed this payee as a fraudster), counterparty.mins_since_beneficiary_add (minutes since this customer last added this payee as a beneficiary).
Features (counts/sums/maximums over the night's earlier events, window = the N minutes before this event):
  f.agents_90m: number of different MFS agents among MFS cash-outs of the same account in the 90 minutes before, this one also counts.
  f.bills_20m: number of earlier bill payments of the same account in 20 minutes.
  f.card_30m / f.card_txn_15m / f.card_count_10m / f.card_cnt_5m: number of earlier card payments of the same card in 30 / 15 / 10 / 5 minutes.
  f.card_max_120m: largest amount among card payments of the same card in 120 minutes, this one also counts.
  f.card_max_30m: largest amount among earlier card payments of the same card in 30 minutes.
  f.small_card_10m: number of earlier card payments of the same card of 100 Taka or less in 10 minutes.
  f.cash_count_60m: number of earlier MFS cash-outs of the same customer in 60 minutes.
  f.cash_max_45m: largest amount among earlier MFS cash-outs of the same account in 45 minutes.
  f.cashouts_10m: number of earlier MFS cash-outs of the same account in 10 minutes.
  f.cp_senders_30m: number of different sending accounts among transfers to the same payee account in 30 minutes, this one also counts.
  f.senders_15m: same, 15 minutes, this one also counts.   f.senders_to_cp_60m: same, 60 minutes, this one also counts.
  f.payers_60m: number of different sending accounts among earlier transfers to the same payee account in 60 minutes (this one does not count).
  f.cust_amt_60m: total amount of earlier transfers or logins of the same customer in 60 minutes.
  f.dev_big_60m: number of earlier transfers or MFS cash-outs from the same device of 10000 Taka or more in 60 minutes.
  f.dev_fail_30m: number of earlier failed logins on the same device in 30 minutes.
  f.dev_people_60m: number of different customers among earlier logins or transfers on the same device in 60 minutes.
  f.devices_60m: number of different devices among earlier logins of the same customer in 60 minutes.
  f.failed_25m and f.failed_logins_20m / f.failed_logins_30m / f.failed_logins_45m / f.failed_logins_60m: number of earlier failed logins of the same customer in 25 / 20 / 30 / 45 / 60 minutes.
  f.last_memo: memo of the customer's latest earlier transfer (same account).  f.last_out_memo: memo of the latest earlier transfer or MFS cash-out (same account).
  f.last_reset_method: method of the latest earlier password reset of the same customer.
  f.new_device: the new device of the latest earlier device change of the same customer.
  f.mins_since_device_change / f.mins_since_reset / f.mins_since_sim_swap: minutes since the customer's latest earlier device change / password reset / SIM swap ("SIM was swapped 60 minutes ago or less" = f.mins_since_sim_swap lte 60).
  f.mins_since_fail / f.mins_since_login: minutes since the customer's latest earlier failed / successful login.
  f.mins_since_out: minutes since the account's latest earlier outgoing payment.
  f.out_count_10m / 15m / 20m / 25m / 30m and f.out_cnt_60m: number of earlier outgoing payments of the same account in that many minutes.
  f.out_sum_15m / 30m / 60m / 90m: total amount of earlier outgoing payments of the same account in that many minutes.
  f.out_sum_30m_inc: total amount of outgoing payments of the same account in 30 minutes, this one also counts.
  f.out_new_sum_90m: total amount of earlier transfers of the same account to payees never paid before, in 90 minutes.
  f.tr_max_60m: largest amount among earlier transfers of the same account in 60 minutes.

CRITICAL: if a phrase describes something that is not EXACTLY one of these keywords (a window that is not listed, such as 50 minutes; a different key; a score; anything undefined), write "fact": "unknown" with the operator and value as said. NEVER substitute the nearest keyword. Every part of the text belongs to the condition; add nothing.

Example. Rule text: Decline it as an account takeover and freeze the account when three things come together: the customer's latest SIM swap was 60 minutes ago or less, it's a transfer to a payee this customer has never paid before, and either the amount is at least 50000 Taka or this account already made at least 1 outgoing payment (a transfer, MFS cash-out, card payment or bill payment) in the 10 minutes before this one. Once that matches, don't check any further rules.
Answer: {"when":{"all":[{"fact":"f.mins_since_sim_swap","op":"lte","value":60},{"fact":"counterparty.is_new","op":"eq","value":true},{"any":[{"fact":"event.amount","op":"gte","value":50000},{"fact":"f.out_count_10m","op":"gte","value":1}]}]},"decision":"DECLINE","reason":"ACCOUNT_TAKEOVER","freeze":true,"stop":true}`;
