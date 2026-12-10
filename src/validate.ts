// Request validation (Problem Statement §7, §8.4).
// Produces exactly one error code per invalid event: MISSING_FIELD, INVALID_FIELD or UNKNOWN_TYPE.
// Session- and account-dependent checks (UNKNOWN_SESSION / UNKNOWN_ACCOUNT) live in the session layer.

import { parseTs, parseDate } from './time.ts';

export class ValidationError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const missing = () => new ValidationError(400, 'MISSING_FIELD');
const invalid = () => new ValidationError(400, 'INVALID_FIELD');

type Check = (v: unknown) => boolean;
interface FieldSpec { name: string; check: Check; optional?: boolean; nullable?: boolean; children?: FieldSpec[] }

const isStr: Check = (v) => typeof v === 'string';
const isInt: Check = (v) => typeof v === 'number' && Number.isInteger(v);
const isNonNegInt: Check = (v) => isInt(v) && (v as number) >= 0;
const isPosInt: Check = (v) => isInt(v) && (v as number) > 0;
const isBool: Check = (v) => typeof v === 'boolean';
const isTs: Check = (v) => parseTs(v) !== null;
const isObj: Check = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isArr: Check = (v) => Array.isArray(v);
const oneOf = (...vals: string[]): Check => (v) => typeof v === 'string' && vals.includes(v);

const f = (name: string, check: Check, extra: Partial<FieldSpec> = {}): FieldSpec => ({ name, check, ...extra });

const CUSTOMER = f('customer', isObj, {
  children: [
    f('id', isStr),
    f('segment', oneOf('STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL')),
    f('age_band', oneOf('18-25', '26-35', '36-45', '46-59', '60+')),
    f('account_age_days', isNonNegInt),
    f('last_active_days', isNonNegInt),
    f('avg_monthly_out', isNonNegInt),
    f('home_geo', isStr),
  ],
});
const ACCOUNT = f('account_id', isStr);
const AMOUNT = f('amount', isPosInt);
const MEMO = f('memo', isStr, { optional: true, nullable: true });

const RULESET_CHILDREN = [
  f('version', isStr),
  f('default', isObj, { children: [f('decision', oneOf('APPROVE', 'HOLD', 'DECLINE')), f('reason', isStr)] }),
  f('rules', isArr),
];

export const MONEY_IN = new Set(['SALARY_CREDIT', 'REMITTANCE_IN']);
export const MONEY_OUT = new Set(['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY']);

export const TYPE_SPECS: Record<string, FieldSpec[]> = {
  ANALYST_VERDICT: [f('ref_seq', isPosInt), f('verdict', oneOf('FRAUD', 'LEGIT'))],
  BENEFICIARY_ADD: [CUSTOMER, f('beneficiary', isObj, { children: [f('account_id', isStr), f('bank', isStr), f('name', isStr)] })],
  BILL_PAY: [CUSTOMER, ACCOUNT, AMOUNT, f('biller_category', isStr)],
  CARD_TXN: [CUSTOMER, ACCOUNT, AMOUNT, f('card_id', isStr),
    f('merchant', isObj, { children: [f('id', isStr), f('category', isStr), f('country', isStr)] }),
    f('entry_mode', oneOf('ONLINE', 'POS'))],
  DEVICE_CHANGE: [CUSTOMER, f('old_device_id', isStr), f('new_device_id', isStr)],
  LOGIN: [CUSTOMER, f('device_id', isStr), f('geo', isStr), f('success', isBool)],
  MFS_CASHOUT: [CUSTOMER, ACCOUNT, AMOUNT, f('agent_id', isStr), f('geo', isStr), MEMO],
  PASSWORD_RESET: [CUSTOMER, f('device_id', isStr), f('method', isStr)],
  REMITTANCE_IN: [CUSTOMER, ACCOUNT, AMOUNT, f('source_country', isStr)],
  RULES_UPDATE: [f('rules', isObj, { children: RULESET_CHILDREN })],
  SALARY_CREDIT: [CUSTOMER, ACCOUNT, AMOUNT, f('source', isStr)],
  SESSION_END: [],
  SESSION_START: [f('config', isObj, {
    children: [
      f('night_start', isTs), f('night_end', isTs),
      f('hold_capacity_per_hour', isNonNegInt), f('gap_timeout_ms', isNonNegInt),
      f('accounts', isArr), f('rules', isObj, { children: RULESET_CHILDREN }),
    ],
  })],
  SIM_SWAP: [CUSTOMER],
  TRANSFER: [CUSTOMER, ACCOUNT, AMOUNT, f('rail', oneOf('NPSB', 'BEFTN', 'RTGS', 'INTERNAL')),
    f('device_id', isStr), f('geo', isStr),
    f('counterparty', isObj, {
      children: [f('account_id', isStr), f('bank', isStr), f('name', isStr),
        f('first_seen', (v) => parseDate(v) !== null, { nullable: true })],
    }), MEMO],
};

/** Two passes so that "absent" problems win over "wrong type" problems anywhere in the event. */
function walk(obj: Record<string, unknown>, specs: FieldSpec[], pass: 'missing' | 'invalid'): void {
  for (const s of specs) {
    const present = Object.prototype.hasOwnProperty.call(obj, s.name);
    const v = obj[s.name];
    if (!present || v === null) {
      if (s.optional) continue;
      if (!present) { if (pass === 'missing') throw missing(); continue; }
      if (s.nullable) continue;                // key present with null where null is allowed (first_seen)
      if (pass === 'missing') throw missing(); // null counts as missing
      continue;
    }
    if (!s.check(v)) { if (pass === 'invalid') throw invalid(); continue; }
    if (s.children) walk(v as Record<string, unknown>, s.children, pass);
  }
}

const ENVELOPE: FieldSpec[] = [f('session_id', isStr), f('seq', isPosInt), f('type', isStr), f('ts', isTs), f('received_at', isTs)];

/** Throws ValidationError, or returns the parsed event unchanged. */
export function validateEvent(body: unknown): Record<string, any> {
  if (!isObj(body)) throw new ValidationError(400, 'MALFORMED_JSON');
  const ev = body as Record<string, any>;
  walk(ev, ENVELOPE, 'missing');
  walk(ev, ENVELOPE, 'invalid');
  const specs = TYPE_SPECS[ev.type];
  if (!specs) throw new ValidationError(400, 'UNKNOWN_TYPE');
  if (parseTs(ev.received_at)!.epoch < parseTs(ev.ts)!.epoch) throw invalid();
  walk(ev, specs, 'missing');
  walk(ev, specs, 'invalid');
  if (ev.type === 'SESSION_START') {
    for (const a of ev.config.accounts) {
      if (!isObj(a)) throw invalid();
      walk(a, [f('account_id', isStr), f('customer_id', isStr), f('balance', isInt)], 'missing');
      walk(a, [f('account_id', isStr), f('customer_id', isStr), f('balance', isInt)], 'invalid');
    }
  }
  return ev;
}
