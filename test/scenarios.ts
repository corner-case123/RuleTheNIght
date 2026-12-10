// Hand-built stress nights with hand-computed expected answers (worked out from the PDFs, not from our code).
// Each night uses the same file format as Night_Watch_Night_0.json so tools/replay.ts can run it against any URL.
// Documented case by case in docs/TEST_CASES.md.

import type { Night, Delivery } from '../tools/replay.ts';

const T0 = Date.UTC(2026, 11, 10, 16, 0, 0); // 2026-12-10T22:00:00+06:00
export function ts(min: number, sec = 0): string {
  return new Date(T0 + min * 60000 + sec * 1000 + 6 * 3600000).toISOString().slice(0, 19) + '+06:00';
}

export const C = (id: string, extra: Record<string, unknown> = {}) => ({
  id, segment: 'SALARIED', age_band: '26-35', account_age_days: 1000, last_active_days: 1,
  avg_monthly_out: 30000, home_geo: 'Dhaka', ...extra,
});

const rs = (version: string, rules: { id: string; priority: number; text: string; enabled?: boolean }[]) => ({
  version, default: { decision: 'APPROVE', reason: 'NONE' },
  rules: rules.map((r) => ({ id: r.id, priority: r.priority, enabled: r.enabled ?? true, text: r.text })),
});

const ACK = { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] };
const money = (decision: string, reasons: string[], matched: string[], bal: number, facts?: Record<string, unknown>, actions: unknown[] = []) =>
  ({ decision, reason_codes: reasons, matched_rules: matched, actions, balance_after: bal, ...(facts ? { facts } : {}) });
const err = (status: number, code: string) => ({ status, body: { error: code } });

function night(name: string, sid: string, accounts: [string, string, number][], rules: any, hold = 10) {
  const deliveries: Delivery[] = [];
  const base = (seq: number, type: string, min: number, sec = 0) => ({ session_id: sid, seq, type, ts: ts(min, sec), received_at: ts(min, sec + 1) });
  const add = (event: any, status: number, body: any, wave = 'seq', block?: number, note?: string) =>
    deliveries.push({ event, status, body, wave, block, note });
  add({ ...base(1, 'SESSION_START', 0), config: {
    night_start: ts(0), night_end: ts(330), hold_capacity_per_hour: hold, gap_timeout_ms: 1500,
    accounts: accounts.map(([a, c, b]) => ({ account_id: a, customer_id: c, balance: b })), rules } }, 200, ACK);
  const tr = (seq: number, min: number, amount: number, o: any = {}) => ({ ...base(seq, 'TRANSFER', min, o.sec ?? 0),
    customer: o.cust ?? C('C-1'), account_id: o.acct ?? 'A-1', amount, rail: o.rail ?? 'NPSB', device_id: o.device ?? 'D-1',
    geo: o.geo ?? 'Dhaka', counterparty: { account_id: o.payee ?? 'X-1', bank: 'Eastern Bank', name: 'Rakib Traders', first_seen: o.firstSeen ?? null },
    ...(o.memo !== undefined ? { memo: o.memo } : {}) });
  const other = (seq: number, type: string, min: number, fields: any) => ({ ...base(seq, type, min), ...fields });
  return { name, sid, deliveries, add, tr, other, base, toNight: (): Night => ({ night: name, deliveries }) };
}

// ------------------------------------------------------------------------------- S1 validation
function s1(): Night {
  const n = night('S1-validation', 'T-S1', [['A-1', 'C-1', 100000], ['A-2', 'C-2', 50000]], rs('R0', []));
  const good = n.tr(2, 5, 1000);
  const mut = (f: (e: any) => void) => { const e = structuredClone(good); f(e); return e; };
  n.deliveries.push({ raw: '{"bad json', wave: 'seq', status: 400, body: { error: 'MALFORMED_JSON' }, note: 'not JSON' });
  n.deliveries.push({ raw: '[1,2,3]', wave: 'seq', status: 400, body: { error: 'MALFORMED_JSON' }, note: 'JSON array, not object' });
  const cases: [string, (e: any) => void, number, string][] = [
    ['amount absent', (e) => delete e.amount, 400, 'MISSING_FIELD'],
    ['amount null', (e) => (e.amount = null), 400, 'MISSING_FIELD'],
    ['amount 10.5', (e) => (e.amount = 10.5), 400, 'INVALID_FIELD'],
    ['amount 0', (e) => (e.amount = 0), 400, 'INVALID_FIELD'],
    ['amount negative', (e) => (e.amount = -5), 400, 'INVALID_FIELD'],
    ['amount as string', (e) => (e.amount = '100'), 400, 'INVALID_FIELD'],
    ['unknown rail', (e) => (e.rail = 'SWIFT'), 400, 'INVALID_FIELD'],
    ['ts without offset', (e) => (e.ts = '2026-12-10 22:05:00'), 400, 'INVALID_FIELD'],
    ['impossible date', (e) => { e.ts = '2026-02-30T22:05:00+06:00'; }, 400, 'INVALID_FIELD'],
    ['seq not integer', (e) => (e.seq = '2'), 400, 'INVALID_FIELD'],
    ['unknown type', (e) => (e.type = 'WIRE'), 400, 'UNKNOWN_TYPE'],
    ['unknown session', (e) => (e.session_id = 'T-NOPE'), 400, 'UNKNOWN_SESSION'],
    ['unknown account', (e) => (e.account_id = 'A-99'), 400, 'UNKNOWN_ACCOUNT'],
    ['INTERNAL to unknown account', (e) => { e.rail = 'INTERNAL'; e.counterparty.account_id = 'A-77'; }, 400, 'UNKNOWN_ACCOUNT'],
    ['first_seen key absent', (e) => delete e.counterparty.first_seen, 400, 'MISSING_FIELD'],
    ['customer.segment absent', (e) => delete e.customer.segment, 400, 'MISSING_FIELD'],
    ['customer.segment unknown', (e) => (e.customer.segment = 'VIP'), 400, 'INVALID_FIELD'],
    ['counterparty null', (e) => (e.counterparty = null), 400, 'MISSING_FIELD'],
    ['received_at before ts', (e) => (e.received_at = ts(4)), 400, 'INVALID_FIELD'],
  ];
  for (const [note, f, st, code] of cases) n.deliveries.push({ event: mut(f), wave: 'seq', ...err(st, code), note });
  n.deliveries.push({ event: n.other(2, 'LOGIN', 5, { customer: C('C-1'), device_id: 'D-1', geo: 'Dhaka', success: 'yes' }), wave: 'seq', ...err(400, 'INVALID_FIELD'), note: 'LOGIN success not boolean' });
  n.add(good, 200, money('APPROVE', ['NONE'], [], 99000), 'seq', undefined, 'valid seq 2 after 21 rejected copies; memo absent is fine');
  n.add(n.other(3, 'MFS_CASHOUT', 6, { customer: C('C-1'), account_id: 'A-1', amount: 500, agent_id: 'G-1', geo: 'Dhaka', memo: null }), 200, money('APPROVE', ['NONE'], [], 98500), 'seq', undefined, 'memo null is fine');
  n.add(n.other(4, 'SALARY_CREDIT', 7, { customer: C('C-2'), account_id: 'A-2', amount: 1500, source: 'ACME' }), 200, money('APPROVE', ['NONE'], [], 51500));
  n.add(n.base(5, 'SESSION_END', 8), 200, ACK);
  return n.toNight();
}

// ------------------------------------------------------------------------------- S2 ledger, holds, verdicts
const HOLD5000 = 'If the amount is 5000 Taka or more, hold it for the analysts as a social engineering scam, and keep checking the rest.';
function s2(): Night {
  const n = night('S2-ledger', 'T-S2', [['A-1', 'C-1', 10000]], rs('R1', [{ id: 'R-H', priority: 10, text: HOLD5000 }]));
  const c = { customer: C('C-1'), account_id: 'A-1' };
  n.add(n.tr(2, 1, 3000), 200, money('APPROVE', ['NONE'], [], 7000, {}));
  n.add(n.other(3, 'CARD_TXN', 2, { ...c, amount: 8000, card_id: 'K-1', merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' }, entry_mode: 'POS' }), 200, money('DECLINE', ['INSUFFICIENT_FUNDS'], [], 7000), 'seq', undefined, '8000 > 7000 available');
  n.add(n.other(4, 'SALARY_CREDIT', 3, { ...c, amount: 5000, source: 'ACME' }), 200, money('APPROVE', ['NONE'], [], 12000));
  n.add(n.tr(5, 4, 6000), 200, money('HOLD', ['SOCIAL_ENGINEERING_SCAM'], ['R-H'], 6000, {}), 'seq', undefined, 'HOLD reserves 6000');
  n.add(n.other(6, 'ANALYST_VERDICT', 5, { ref_seq: 5, verdict: 'LEGIT' }), 200, ACK, 'seq', undefined, 'LEGIT captures: balance stays 6000');
  n.add(n.other(7, 'BILL_PAY', 6, { ...c, amount: 5000, biller_category: 'ELECTRICITY' }), 200, money('HOLD', ['SOCIAL_ENGINEERING_SCAM'], ['R-H'], 1000, {}));
  n.add(n.other(8, 'ANALYST_VERDICT', 7, { ref_seq: 7, verdict: 'FRAUD' }), 200, ACK, 'seq', undefined, 'FRAUD releases 5000');
  n.add(n.other(9, 'ANALYST_VERDICT', 8, { ref_seq: 7, verdict: 'FRAUD' }), 200, ACK, 'seq', undefined, 'repeated verdict: no effect');
  n.add(n.other(10, 'ANALYST_VERDICT', 9, { ref_seq: 2, verdict: 'FRAUD' }), 200, ACK, 'seq', undefined, 'verdict on an approved event: no money effect');
  n.add(n.other(11, 'MFS_CASHOUT', 10, { ...c, amount: 6000, agent_id: 'G-1', geo: 'Dhaka' }), 200, money('HOLD', ['SOCIAL_ENGINEERING_SCAM'], ['R-H'], 0, {}), 'seq', undefined, 'available == amount is allowed');
  n.add(n.tr(12, 11, 1), 200, money('DECLINE', ['INSUFFICIENT_FUNDS'], [], 0));
  n.add(n.other(13, 'ANALYST_VERDICT', 12, { ref_seq: 11, verdict: 'LEGIT' }), 200, ACK);
  n.add(n.other(14, 'REMITTANCE_IN', 13, { ...c, amount: 2500, source_country: 'AE' }), 200, money('APPROVE', ['NONE'], [], 2500));
  n.add(n.other(15, 'ANALYST_VERDICT', 14, { ref_seq: 99, verdict: 'FRAUD' }), 200, ACK, 'seq', undefined, 'verdict about a future seq: no effect');
  n.add(n.tr(16, 15, 2500), 200, money('APPROVE', ['NONE'], [], 0, {}));
  n.add(n.base(17, 'SESSION_END', 16), 200, ACK);
  return n.toNight();
}

// ------------------------------------------------------------------------------- S3 freeze
function s3(): Night {
  const n = night('S3-freeze', 'T-S3', [['A-1', 'C-1', 100000], ['A-2', 'C-2', 50000]], rs('R1', [
    { id: 'R-F', priority: 10, text: 'Decline it as mule activity and freeze the account if the amount is more than 20000 Taka, and don\'t check any further rules.' }]));
  n.add(n.tr(2, 1, 25000), 200, money('DECLINE', ['MULE_ACTIVITY'], ['R-F'], 100000, {}, [{ type: 'FREEZE', account_id: 'A-1' }]));
  n.add(n.tr(3, 2, 100), 200, money('DECLINE', ['ACCOUNT_FROZEN'], [], 100000));
  n.add(n.other(4, 'REMITTANCE_IN', 3, { customer: C('C-1'), account_id: 'A-1', amount: 1000, source_country: 'MY' }), 200, money('APPROVE', ['NONE'], [], 101000), 'seq', undefined, 'money in still credited to a frozen account');
  n.add(n.other(5, 'CARD_TXN', 4, { customer: C('C-1'), account_id: 'A-1', amount: 50, card_id: 'K-1', merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' }, entry_mode: 'POS' }), 200, money('DECLINE', ['ACCOUNT_FROZEN'], [], 101000));
  n.add(n.tr(6, 5, 20000, { acct: 'A-2', cust: C('C-2') }), 200, money('APPROVE', ['NONE'], [], 30000, {}), 'seq', undefined, 'exactly 20000 is not more than 20000');
  n.add(n.base(7, 'SESSION_END', 6), 200, ACK);
  return n.toNight();
}

// ------------------------------------------------------------------------------- S4 hold capacity
function s4(): Night {
  const n = night('S4-capacity', 'T-S4', [['A-1', 'C-1', 100000]], rs('R1', [{ id: 'R-H', priority: 10, text: HOLD5000 }]), 1);
  n.add(n.tr(2, 10, 5000), 200, money('HOLD', ['SOCIAL_ENGINEERING_SCAM'], ['R-H'], 95000, {}));
  n.add(n.tr(3, 20, 6000), 200, money('APPROVE', ['HOLD_CAPACITY_EXCEEDED'], ['R-H'], 89000, {}), 'seq', undefined, 'capacity 1 used in hour 22');
  n.add(n.other(4, 'ANALYST_VERDICT', 30, { ref_seq: 2, verdict: 'FRAUD' }), 200, ACK, 'seq', undefined, 'release 5000, capacity is not given back');
  n.add(n.tr(5, 50, 7000), 200, money('APPROVE', ['HOLD_CAPACITY_EXCEEDED'], ['R-H'], 87000, {}));
  n.add(n.tr(6, 65, 5000), 200, money('HOLD', ['SOCIAL_ENGINEERING_SCAM'], ['R-H'], 82000, {}), 'seq', undefined, '23:05 is a new Dhaka hour');
  n.add(n.base(7, 'SESSION_END', 70), 200, ACK);
  return n.toNight();
}

// ------------------------------------------------------------------------------- S5 internal transfers
function s5(): Night {
  const n = night('S5-internal', 'T-S5', [['A-1', 'C-1', 100000], ['A-2', 'C-2', 50000]], rs('R1', [
    { id: 'R-I', priority: 10, text: 'If both the transfer is sent over the INTERNAL rail and the amount is at least 40000 Taka, hold it for the analysts as mule activity, and keep checking the rest.' }]));
  const toA2 = { rail: 'INTERNAL', payee: 'A-2' };
  n.add(n.tr(2, 1, 10000, toA2), 200, money('APPROVE', ['NONE'], [], 90000, {}), 'seq', undefined, 'credits A-2 immediately');
  n.add(n.tr(3, 2, 60000, { acct: 'A-2', cust: C('C-2') }), 200, money('APPROVE', ['NONE'], [], 0, {}), 'seq', undefined, 'A-2 can spend 50000+10000');
  n.add(n.tr(4, 3, 40000, toA2), 200, money('HOLD', ['MULE_ACTIVITY'], ['R-I'], 50000, {}));
  n.add(n.tr(5, 4, 1000, { acct: 'A-2', cust: C('C-2') }), 200, money('DECLINE', ['INSUFFICIENT_FUNDS'], [], 0), 'seq', undefined, 'held INTERNAL not credited yet');
  n.add(n.other(6, 'ANALYST_VERDICT', 5, { ref_seq: 4, verdict: 'LEGIT' }), 200, ACK, 'seq', undefined, 'LEGIT credits the receiver');
  n.add(n.tr(7, 6, 1000, { acct: 'A-2', cust: C('C-2') }), 200, money('APPROVE', ['NONE'], [], 39000, {}));
  n.add(n.base(8, 'SESSION_END', 7), 200, ACK);
  return n.toNight();
}

// ------------------------------------------------------------------------------- S6 out-of-order, gaps, duplicates
function s6(): Night {
  const n = night('S6-ordering', 'T-S6', [['A-1', 'C-1', 100000]], rs('R0', []));
  n.add(n.tr(3, 3, 300), 200, money('APPROVE', ['NONE'], [], 99500, {}), 'ooo', 0, 'arrives before seq 2');
  n.add(n.tr(2, 2, 200), 200, money('APPROVE', ['NONE'], [], 99800, {}), 'ooo', 0);
  n.add(n.tr(5, 5, 500), 200, money('APPROVE', ['NONE'], [], 99000, {}), 'seq', undefined, 'seq 4 lost: given up after gap_timeout_ms');
  n.add(n.tr(4, 4, 400), 409, { error: 'STALE_SEQ' }, 'seq', undefined, 'late copy of the given-up seq 4');
  const dup = n.tr(5, 5, 500); dup.received_at = ts(5, 9);
  n.add(dup, 200, money('APPROVE', ['NONE'], [], 99000, {}), 'seq', undefined, 'duplicate (new received_at) replays the first answer');
  n.add(n.tr(5, 5, 999), 409, { error: 'PAYLOAD_MISMATCH' }, 'seq', undefined, 'same seq, different payload');
  n.add(n.tr(2, 2, 200), 200, money('APPROVE', ['NONE'], [], 99800, {}), 'seq', undefined, 'old duplicate still answered the same');
  // a reversed wave of 4 with the session end
  n.add(n.tr(9, 9, 10), 200, money('APPROVE', ['NONE'], [], 98960, {}), 'ooo', 1);
  n.add(n.tr(8, 8, 10), 200, money('APPROVE', ['NONE'], [], 98970, {}), 'ooo', 1);
  n.add(n.tr(7, 7, 10), 200, money('APPROVE', ['NONE'], [], 98980, {}), 'ooo', 1);
  n.add(n.tr(6, 6, 10), 200, money('APPROVE', ['NONE'], [], 98990, {}), 'ooo', 1);
  n.add(n.base(10, 'SESSION_END', 10), 200, ACK);
  return n.toNight();
}

// ------------------------------------------------------------------------------- S7 rush hour
function s7(): Night {
  const n = night('S7-rush', 'T-S7', [['A-1', 'C-1', 10000]], rs('R0', []));
  for (let k = 0; k < 30; k++) {
    const seq = 2 + k;
    const ok = k < 10;
    n.add(n.tr(seq, 1, 1000, { sec: k }), 200, ok ? money('APPROVE', ['NONE'], [], 10000 - (k + 1) * 1000, {}) : money('DECLINE', ['INSUFFICIENT_FUNDS'], [], 0), 'rush', 0);
  }
  n.add(n.base(32, 'SESSION_END', 2), 200, ACK);
  return n.toNight();
}

// ------------------------------------------------------------------------------- S8 features + mid-night RULES_UPDATE
function s8(): Night {
  const n = night('S8-features', 'T-S8', [['A-1', 'C-1', 500000], ['A-2', 'C-2', 500000], ['A-3', 'C-3', 500000]], rs('R1', [
    { id: 'R-0', priority: 10, text: 'If the amount is more than 9999999 Taka, decline it as mule activity, and keep checking the rest.' }]));
  const c1 = C('C-1');
  n.add(n.other(2, 'LOGIN', 0, { customer: c1, device_id: 'D-1', geo: 'Dhaka', success: false }), 200, ACK);
  n.add(n.other(3, 'LOGIN', 5, { customer: c1, device_id: 'D-1', geo: 'Dhaka', success: false }), 200, ACK);
  n.add(n.other(4, 'LOGIN', 10, { customer: c1, device_id: 'D-2', geo: 'Dhaka', success: true }), 200, ACK);
  n.add(n.other(5, 'SIM_SWAP', 12, { customer: c1 }), 200, ACK);
  n.add(n.other(6, 'PASSWORD_RESET', 14, { customer: c1, device_id: 'D-2', method: 'CALL_CENTER' }), 200, ACK);
  n.add(n.other(7, 'DEVICE_CHANGE', 15, { customer: c1, old_device_id: 'D-1', new_device_id: 'D-9' }), 200, ACK);
  n.add(n.other(8, 'BENEFICIARY_ADD', 16, { customer: c1, beneficiary: { account_id: 'X-5', bank: 'City Bank', name: 'Karim' } }), 200, ACK);
  n.add(n.tr(9, 20, 2000, { payee: 'X-5', device: 'D-9', memo: 'rent' }), 200, money('APPROVE', ['NONE'], [], 498000, {}));
  const card = (seq: number, min: number, amount: number) => n.other(seq, 'CARD_TXN', min, { customer: c1, account_id: 'A-1', amount, card_id: 'K-1', merchant: { id: 'M-9', category: 'GAMING', country: 'SG' }, entry_mode: 'ONLINE' });
  n.add(card(10, 22, 50), 200, money('APPROVE', ['NONE'], [], 497950, {}));
  n.add(card(11, 23, 80), 200, money('APPROVE', ['NONE'], [], 497870, {}));
  n.add(n.other(12, 'MFS_CASHOUT', 25, { customer: c1, account_id: 'A-1', amount: 3000, agent_id: 'G-1', geo: 'Dhaka', memo: null }), 200, money('APPROVE', ['NONE'], [], 494870, {}));
  n.add(n.tr(13, 26, 7000, { acct: 'A-2', cust: C('C-2'), payee: 'X-5', device: 'D-9', firstSeen: '2026-12-01' }), 200, money('APPROVE', ['NONE'], [], 493000, {}));
  n.add({ ...n.base(14, 'RULES_UPDATE', 28), rules: rs('R2', [
    { id: 'R-A', priority: 10, text: 'If the customer has failed to log in 2 or more times in the 30 minutes before this event, hold it for the analysts as an account takeover, and keep checking the rest.' },
    { id: 'R-B', priority: 20, text: 'Decline it as card testing when the same card has been used for at least 2 card payments of 100 Taka or less in the 10 minutes before this one, and don\'t check any further rules.' },
    { id: 'R-C', priority: 30, text: 'If the payee account has received transfers from 2 or more different sending accounts in the 15 minutes before this one, including this one, hold it for the analysts as mule activity, and keep checking the rest.' },
    { id: 'R-D', priority: 40, text: 'Hold it for the analysts as an account takeover if the customer\'s SIM was swapped 30 minutes ago or less, and keep checking the rest.' },
    { id: 'R-E', priority: 50, enabled: false, text: 'If the total amount of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 60 minutes before this one is more than 1 Taka, decline it as mule activity, and keep checking the rest.' },
    { id: 'R-F', priority: 60, text: 'If the number of minutes since the customer last added this payee as a beneficiary is 20 or less, hold it for the analysts as a social engineering scam, and keep checking the rest.' },
    { id: 'R-G', priority: 70, text: 'If the method of the customer\'s latest password reset is one of "CALL_CENTER" or "BRANCH", hold it for the analysts as an account takeover, and keep checking the rest.' },
    { id: 'R-H', priority: 80, text: 'If the number of outgoing payments (transfers, MFS cash-outs, card payments or bill payments) from the same account in the 30 minutes before this one is at least 3, approve it with no fraud reason, and keep checking the rest.' },
  ]) }, 200, ACK);
  n.add(n.tr(15, 30, 4000, { payee: 'X-5', device: 'D-9', geo: 'Chittagong' }), 200, money('HOLD', ['ACCOUNT_TAKEOVER', 'MULE_ACTIVITY', 'SOCIAL_ENGINEERING_SCAM'],
    ['R-A', 'R-C', 'R-D', 'R-F', 'R-G', 'R-H'], 490870, {
      'f.failed_logins_30m': 2, 'f.small_card_10m': null, 'f.senders_15m': 2, 'f.mins_since_sim_swap': 18,
      'counterparty.mins_since_beneficiary_add': 14, 'f.last_reset_method': 'CALL_CENTER', 'f.out_count_30m': 4 }),
    'seq', undefined, 'features see events from before the RULES_UPDATE');
  n.add(card(16, 31, 90), 200, money('DECLINE', ['CARD_TESTING'], ['R-B'], 490870, {
    'f.failed_logins_30m': 1, 'f.small_card_10m': 2, 'f.senders_15m': null, 'f.mins_since_sim_swap': 19,
    'counterparty.mins_since_beneficiary_add': null, 'f.last_reset_method': 'CALL_CENTER', 'f.out_count_30m': 5 }),
    'seq', undefined, 'stop rule; window edge 22:01 drops the 22:00 failed login');
  n.add(n.tr(17, 45, 100, { acct: 'A-3', cust: C('C-3'), payee: 'X-6', device: 'D-3', firstSeen: '2026-11-01' }), 200, money('APPROVE', ['NONE'], [], 499900, {
    'f.failed_logins_30m': 0, 'f.small_card_10m': null, 'f.senders_15m': 1, 'f.mins_since_sim_swap': null,
    'counterparty.mins_since_beneficiary_add': null, 'f.last_reset_method': null, 'f.out_count_30m': 0 }),
    'seq', undefined, 'other customer: zeros vs nulls');
  n.add(n.base(18, 'SESSION_END', 50), 200, ACK);
  return n.toNight();
}

// ------------------------------------------------------------------------------- S9 built-in facts + confirmed fraud payee
function s9(): Night {
  const n = night('S9-builtins', 'T-S9', [['A-1', 'C-1', 100000], ['A-2', 'C-2', 800]], rs('R1', [
    { id: 'B-1', priority: 10, text: 'If the transaction was made outside the customer\'s home city and the amount is more than 200 percent of the customer\'s average monthly outgoing amount, hold it for the analysts as a social engineering scam, and keep checking the rest.' },
    { id: 'B-2', priority: 20, text: 'If the payee was first paid 30 days ago or more and the hour a Dhaka clock showed is at least 23, approve it with no fraud reason, and don\'t check any further rules.' },
    { id: 'B-3', priority: 30, text: 'If the analysts have confirmed this payee as a fraudster, decline it as mule activity and freeze the account, and don\'t check any further rules.' },
    { id: 'B-4', priority: 40, text: 'If what the customer could still spend before this payment is less than 1000 Taka, hold it for the analysts as an account takeover, and keep checking the rest.' },
  ]));
  const c1 = C('C-1', { avg_monthly_out: 10000 });
  n.add(n.tr(2, 30, 25000, { cust: c1, geo: 'Sylhet' }), 200, money('HOLD', ['SOCIAL_ENGINEERING_SCAM'], ['B-1'], 75000, {
    'txn.geo_is_home': false, 'txn.amount_pct_of_monthly_avg': 250, 'counterparty.first_seen_days': null, 'txn.hour': 22,
    'counterparty.confirmed_fraud': false, 'account.balance': 100000 }));
  n.add(n.other(3, 'ANALYST_VERDICT', 40, { ref_seq: 2, verdict: 'FRAUD' }), 200, ACK, 'seq', undefined, 'releases 25000 and marks payee X-1');
  n.add(n.tr(4, 65, 100, { cust: c1, firstSeen: '2026-11-01' }), 200, money('APPROVE', ['NONE'], ['B-2'], 99900, {
    'txn.geo_is_home': true, 'txn.amount_pct_of_monthly_avg': 1, 'counterparty.first_seen_days': 39, 'txn.hour': 23,
    'counterparty.confirmed_fraud': true, 'account.balance': 100000 }), 'seq', undefined, 'B-2 stops before B-3');
  n.add(n.tr(5, 70, 99500, { cust: c1, firstSeen: '2026-12-09' }), 200, money('DECLINE', ['MULE_ACTIVITY'], ['B-3'], 99900, {
    'txn.geo_is_home': true, 'txn.amount_pct_of_monthly_avg': 995, 'counterparty.first_seen_days': 1, 'txn.hour': 23,
    'counterparty.confirmed_fraud': true, 'account.balance': 99900 }, [{ type: 'FREEZE', account_id: 'A-1' }]));
  n.add(n.other(6, 'BILL_PAY', 71, { customer: c1, account_id: 'A-1', amount: 10, biller_category: 'GAS' }), 200, money('DECLINE', ['ACCOUNT_FROZEN'], [], 99900));
  n.add(n.other(7, 'CARD_TXN', 80, { customer: C('C-2', { avg_monthly_out: 0 }), account_id: 'A-2', amount: 500, card_id: 'K-2', merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' }, entry_mode: 'POS' }),
    200, money('HOLD', ['ACCOUNT_TAKEOVER'], ['B-4'], 300, {
      'txn.geo_is_home': null, 'txn.amount_pct_of_monthly_avg': 50000, 'counterparty.first_seen_days': null, 'txn.hour': 23,
      'counterparty.confirmed_fraud': null, 'account.balance': 800 }), 'seq', undefined, 'card payment: no geo, no payee; avg 0 -> divide by 1');
  n.add(n.base(8, 'SESSION_END', 90), 200, ACK);
  return n.toNight();
}

// ------------------------------------------------------------------------------- S10 combination, not/neq/missing, contains_any
function s10(): Night {
  const n = night('S10-logic', 'T-S10', [['A-1', 'C-1', 100000], ['A-4', 'C-4', 1000]], rs('R1', [
    { id: 'M-1', priority: 10, text: 'If the amount is at least 1000 Taka, hold it for the analysts as mule activity, and keep checking the rest.' },
    { id: 'M-2', priority: 10, text: 'If it is not the case that the memo is equal to "salary", decline it as a social engineering scam, and keep checking the rest.' },
    { id: 'M-3', priority: 5, text: 'If the memo is not equal to "gift", approve it with no fraud reason, and keep checking the rest.' },
    { id: 'M-4', priority: 50, text: 'If the memo contains any of these, ignoring case: "Bonus", "লটারি", hold it for the analysts as a social engineering scam, and don\'t check any further rules.' },
    { id: 'M-5', priority: 60, text: 'If the customer is elderly, decline it as a social engineering scam, and keep checking the rest.' },
  ]));
  n.add(n.tr(2, 1, 2000), 200, money('DECLINE', ['MULE_ACTIVITY', 'SOCIAL_ENGINEERING_SCAM'], ['M-1', 'M-2'], 100000, {}), 'seq', undefined, 'memo absent: neq is false, not(eq) is true; tie on priority broken by id');
  n.add(n.tr(3, 2, 500, { memo: 'INVEST BONUS now' }), 200, money('DECLINE', ['SOCIAL_ENGINEERING_SCAM'], ['M-3', 'M-2', 'M-4'], 100000, {}), 'seq', undefined, 'contains_any ignores case; NONE dropped when other reasons exist');
  n.add(n.tr(4, 3, 500, { memo: 'salary' }), 200, money('APPROVE', ['NONE'], ['M-3'], 99500, {}));
  n.add(n.tr(5, 4, 300, { acct: 'A-4', cust: C('C-4', { segment: 'ELDERLY', age_band: '60+' }), memo: 'লটারি জিতেছি' }), 200, money('DECLINE', ['SOCIAL_ENGINEERING_SCAM'], ['M-3', 'M-2', 'M-4'], 1000, {}), 'seq', undefined, 'Bangla substring match; stop before M-5');
  n.add(n.base(6, 'SESSION_END', 5), 200, ACK);
  return n.toNight();
}

// ------------------------------------------------------------------------------- S11 isolation (two nights interleaved)
function s11(): Night {
  const a = night('S11-isolation', 'T-S11a', [['A-1', 'C-1', 1000]], rs('R0', []));
  const b = night('x', 'T-S11b', [['A-1', 'C-1', 5000]], rs('R1', [{ id: 'R-H', priority: 10, text: HOLD5000 }]));
  a.deliveries.push(b.deliveries[0]);
  a.add(a.tr(2, 1, 1000), 200, money('APPROVE', ['NONE'], [], 0, {}), 'mix', 0);
  a.add(b.tr(2, 1, 5000), 200, money('HOLD', ['SOCIAL_ENGINEERING_SCAM'], ['R-H'], 0, {}), 'mix', 0);
  a.add(a.tr(3, 2, 1), 200, money('DECLINE', ['INSUFFICIENT_FUNDS'], [], 0), 'mix', 0);
  a.add(b.other(3, 'ANALYST_VERDICT', 2, { ref_seq: 2, verdict: 'FRAUD' }), 200, ACK, 'mix', 0);
  a.add(b.tr(4, 3, 100), 200, money('APPROVE', ['NONE'], [], 4900, {}), 'seq');
  a.add(a.base(4, 'SESSION_END', 4), 200, ACK);
  a.add(b.base(5, 'SESSION_END', 4), 200, ACK);
  return a.toNight();
}

export const SCENARIOS: Night[] = [s1(), s2(), s3(), s4(), s5(), s6(), s7(), s8(), s9(), s10(), s11()];

/** Same nights with unique session ids, so a deployed server can be tested repeatedly. */
export function withSuffix(n: Night, suffix: string): Night {
  return { night: n.night, deliveries: n.deliveries.map((d) => d.event ? { ...d, event: { ...d.event, session_id: d.event.session_id + suffix } } : d) };
}
