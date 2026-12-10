// The keyword table (Rule Language §2) as data, plus one generic engine that computes every feature.
// Each feature = (aggregation, event types, key shared with the current event, filter, window, include-current, empty value).

import { parseTs, parseDate } from './time.ts';

export type Ev = Record<string, any>;
export const MISSING = undefined;

type Key = 'account' | 'customer' | 'card' | 'device' | 'payee';
type Agg = 'count' | 'sum' | 'max' | 'distinct' | 'latestField' | 'minsSince';

export interface FeatureSpec {
  name: string;
  agg: Agg;
  types: string[];
  key: Key;
  field?: string;                 // value aggregated (sum/max/distinct/latestField)
  filter?: (e: Ev) => boolean;
  windowMin?: number;             // absent = whole night (latest / minsSince)
  inc?: boolean;                  // current event also counts if it qualifies
  emptyMissing?: boolean;         // value when nothing counts: missing (true) or 0 (false)
}

export const OUT4 = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];
const failed = (e: Ev) => e.success === false;
const succeeded = (e: Ev) => e.success === true;
const firstSeenNull = (e: Ev) => e.counterparty == null || e.counterparty.first_seen == null;

const specs: FeatureSpec[] = [
  { name: 'f.agents_90m', agg: 'distinct', field: 'agent_id', types: ['MFS_CASHOUT'], key: 'account', windowMin: 90, inc: true },
  { name: 'f.bills_20m', agg: 'count', types: ['BILL_PAY'], key: 'account', windowMin: 20 },
  { name: 'f.card_30m', agg: 'count', types: ['CARD_TXN'], key: 'card', windowMin: 30 },
  { name: 'f.card_cnt_5m', agg: 'count', types: ['CARD_TXN'], key: 'card', windowMin: 5 },
  { name: 'f.card_count_10m', agg: 'count', types: ['CARD_TXN'], key: 'card', windowMin: 10 },
  { name: 'f.card_max_120m', agg: 'max', field: 'amount', types: ['CARD_TXN'], key: 'card', windowMin: 120, inc: true, emptyMissing: true },
  { name: 'f.card_max_30m', agg: 'max', field: 'amount', types: ['CARD_TXN'], key: 'card', windowMin: 30, emptyMissing: true },
  { name: 'f.card_txn_15m', agg: 'count', types: ['CARD_TXN'], key: 'card', windowMin: 15 },
  { name: 'f.cash_count_60m', agg: 'count', types: ['MFS_CASHOUT'], key: 'customer', windowMin: 60 },
  { name: 'f.cash_max_45m', agg: 'max', field: 'amount', types: ['MFS_CASHOUT'], key: 'account', windowMin: 45, emptyMissing: true },
  { name: 'f.cashouts_10m', agg: 'count', types: ['MFS_CASHOUT'], key: 'account', windowMin: 10 },
  { name: 'f.cp_senders_30m', agg: 'distinct', field: 'account_id', types: ['TRANSFER'], key: 'payee', windowMin: 30, inc: true },
  { name: 'f.cust_amt_60m', agg: 'sum', field: 'amount', types: ['TRANSFER', 'LOGIN'], key: 'customer', windowMin: 60 },
  { name: 'f.dev_big_60m', agg: 'count', types: ['TRANSFER', 'MFS_CASHOUT'], key: 'device', windowMin: 60,
    filter: (e) => typeof e.amount === 'number' && e.amount >= 10000 },
  { name: 'f.dev_fail_30m', agg: 'count', types: ['LOGIN'], key: 'device', windowMin: 30, filter: failed },
  { name: 'f.dev_people_60m', agg: 'distinct', field: 'customer.id', types: ['LOGIN', 'TRANSFER'], key: 'device', windowMin: 60 },
  { name: 'f.devices_60m', agg: 'distinct', field: 'device_id', types: ['LOGIN'], key: 'customer', windowMin: 60 },
  { name: 'f.failed_25m', agg: 'count', types: ['LOGIN'], key: 'customer', windowMin: 25, filter: failed },
  ...[20, 30, 45, 60].map((n): FeatureSpec => ({ name: `f.failed_logins_${n}m`, agg: 'count', types: ['LOGIN'], key: 'customer', windowMin: n, filter: failed })),
  { name: 'f.last_memo', agg: 'latestField', field: 'memo', types: ['TRANSFER'], key: 'account' },
  { name: 'f.last_out_memo', agg: 'latestField', field: 'memo', types: ['TRANSFER', 'MFS_CASHOUT'], key: 'account' },
  { name: 'f.last_reset_method', agg: 'latestField', field: 'method', types: ['PASSWORD_RESET'], key: 'customer' },
  { name: 'f.mins_since_device_change', agg: 'minsSince', types: ['DEVICE_CHANGE'], key: 'customer' },
  { name: 'f.mins_since_fail', agg: 'minsSince', types: ['LOGIN'], key: 'customer', filter: failed },
  { name: 'f.mins_since_login', agg: 'minsSince', types: ['LOGIN'], key: 'customer', filter: succeeded },
  { name: 'f.mins_since_out', agg: 'minsSince', types: OUT4, key: 'account' },
  { name: 'f.mins_since_reset', agg: 'minsSince', types: ['PASSWORD_RESET'], key: 'customer' },
  { name: 'f.mins_since_sim_swap', agg: 'minsSince', types: ['SIM_SWAP'], key: 'customer' },
  { name: 'f.new_device', agg: 'latestField', field: 'new_device_id', types: ['DEVICE_CHANGE'], key: 'customer' },
  { name: 'f.out_cnt_60m', agg: 'count', types: OUT4, key: 'account', windowMin: 60 },
  ...[10, 15, 20, 25, 30].map((n): FeatureSpec => ({ name: `f.out_count_${n}m`, agg: 'count', types: OUT4, key: 'account', windowMin: n })),
  { name: 'f.out_new_sum_90m', agg: 'sum', field: 'amount', types: ['TRANSFER'], key: 'account', windowMin: 90, filter: firstSeenNull },
  { name: 'f.out_sum_30m_inc', agg: 'sum', field: 'amount', types: OUT4, key: 'account', windowMin: 30, inc: true },
  ...[15, 30, 60, 90].map((n): FeatureSpec => ({ name: `f.out_sum_${n}m`, agg: 'sum', field: 'amount', types: OUT4, key: 'account', windowMin: n })),
  { name: 'f.payers_60m', agg: 'distinct', field: 'account_id', types: ['TRANSFER'], key: 'payee', windowMin: 60 },
  { name: 'f.senders_15m', agg: 'distinct', field: 'account_id', types: ['TRANSFER'], key: 'payee', windowMin: 15, inc: true },
  { name: 'f.senders_to_cp_60m', agg: 'distinct', field: 'account_id', types: ['TRANSFER'], key: 'payee', windowMin: 60, inc: true },
  { name: 'f.small_card_10m', agg: 'count', types: ['CARD_TXN'], key: 'card', windowMin: 10,
    filter: (e) => typeof e.amount === 'number' && e.amount <= 100 },
  { name: 'f.tr_max_60m', agg: 'max', field: 'amount', types: ['TRANSFER'], key: 'account', windowMin: 60, emptyMissing: true },
];

export const FEATURES: Map<string, FeatureSpec> = new Map(specs.map((s) => [s.name, s]));
export const FEATURE_SPECS = specs;

export const BUILTINS = new Set([
  'account.balance', 'txn.hour', 'txn.geo_is_home', 'txn.amount_pct_of_monthly_avg',
  'counterparty.is_new', 'counterparty.first_seen_days', 'counterparty.confirmed_fraud',
  'counterparty.mins_since_beneficiary_add',
]);

/** Keywords that are graded in `facts` (features + built-ins). event.* is never echoed. */
export function isFactKeyword(name: string): boolean {
  return FEATURES.has(name) || BUILTINS.has(name);
}

export function getPath(obj: any, path: string): any {
  let cur = obj;
  for (const p of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return MISSING;
    if (!Object.prototype.hasOwnProperty.call(cur, p)) return MISSING;
    cur = cur[p];
  }
  return cur === null ? MISSING : cur;
}

function keyOf(e: Ev, key: Key): any {
  switch (key) {
    case 'account': return e.account_id ?? MISSING;
    case 'customer': return e.customer?.id ?? MISSING;
    case 'card': return e.card_id ?? MISSING;
    case 'device': return e.device_id ?? MISSING;
    case 'payee': return e.counterparty?.account_id ?? MISSING;
  }
}

const tag = (v: unknown) => `${typeof v}:${String(v)}`;
export const epochOf = (e: Ev): number => (e.__t ??= parseTs(e.ts)!.epoch);

export function computeFeature(spec: FeatureSpec, cur: Ev, history: Ev[]): any {
  const k = keyOf(cur, spec.key);
  if (k === MISSING) return MISSING;
  const t = epochOf(cur);
  const lo = spec.windowMin === undefined ? -Infinity : t - spec.windowMin * 60;
  const qualifies = (e: Ev) =>
    spec.types.includes(e.type) && keyOf(e, spec.key) === k && (!spec.filter || spec.filter(e));

  if (spec.agg === 'latestField' || spec.agg === 'minsSince') {
    for (let i = history.length - 1; i >= 0; i--) {
      const e = history[i];
      if (!qualifies(e)) continue;
      if (spec.agg === 'minsSince') return Math.floor((t - epochOf(e)) / 60);
      return getPath(e, spec.field!);
    }
    return MISSING;
  }

  const pool: Ev[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const e = history[i];
    const te = epochOf(e);
    if (te < lo) break;           // history is in seq order and ts strictly increases with seq
    if (te <= t && qualifies(e)) pool.push(e);
  }
  if (spec.inc && qualifies(cur)) pool.push(cur);

  switch (spec.agg) {
    case 'count': return pool.length;
    case 'sum': {
      let s = 0;
      for (const e of pool) { const v = getPath(e, spec.field!); if (typeof v === 'number') s += v; }
      return s;
    }
    case 'max': {
      let m: number | undefined;
      for (const e of pool) { const v = getPath(e, spec.field!); if (typeof v === 'number' && (m === undefined || v > m)) m = v; }
      return m === undefined ? (spec.emptyMissing ? MISSING : 0) : m;
    }
    case 'distinct': {
      const set = new Set<string>();
      for (const e of pool) { const v = getPath(e, spec.field!); if (v !== MISSING) set.add(tag(v)); }
      return set.size;
    }
  }
  return MISSING;
}

/** Built-in facts (Rule Language §1.5). `ctx` carries the bank state just before this event. */
export interface BuiltinCtx { availableBefore: number; fraudPayees: Set<string>; history: Ev[] }

export function computeBuiltin(name: string, e: Ev, ctx: BuiltinCtx): any {
  const isTransfer = e.type === 'TRANSFER';
  switch (name) {
    case 'account.balance': return ctx.availableBefore;
    case 'txn.hour': return parseTs(e.ts)!.dhakaHour;
    case 'txn.geo_is_home': return typeof e.geo === 'string' ? e.geo === e.customer?.home_geo : MISSING;
    case 'txn.amount_pct_of_monthly_avg': {
      const avg = e.customer?.avg_monthly_out;
      if (typeof e.amount !== 'number' || typeof avg !== 'number') return MISSING;
      return Math.floor((e.amount * 100) / Math.max(1, avg));
    }
    case 'counterparty.is_new': return isTransfer ? e.counterparty.first_seen === null : MISSING;
    case 'counterparty.first_seen_days': {
      if (!isTransfer || e.counterparty.first_seen == null) return MISSING;
      return parseTs(e.ts)!.dhakaDay - parseDate(e.counterparty.first_seen)!;
    }
    case 'counterparty.confirmed_fraud': return isTransfer ? ctx.fraudPayees.has(e.counterparty.account_id) : MISSING;
    case 'counterparty.mins_since_beneficiary_add': {
      if (!isTransfer) return MISSING;
      const payee = e.counterparty.account_id, cust = e.customer?.id;
      for (let i = ctx.history.length - 1; i >= 0; i--) {
        const h = ctx.history[i];
        if (h.type === 'BENEFICIARY_ADD' && h.customer?.id === cust && h.beneficiary?.account_id === payee) {
          return Math.floor((epochOf(e) - epochOf(h)) / 60);
        }
      }
      return MISSING;
    }
  }
  return MISSING;
}
