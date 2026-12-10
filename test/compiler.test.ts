// Compiler robustness: paraphrased rule texts written to the desk's conventions (Rule Language §1.7),
// each with the exact compiled rule it must produce.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRuleText } from '../src/compiler.ts';

const OUT = 'outgoing payments (transfers, MFS cash-outs, card payments or bill payments)';
const L = (fact: string, op: string, value?: unknown) => (op === 'is_missing' ? { fact, op } : { fact, op, value });

export const COMPILER_CASES: { name: string; text: string; when: unknown; then: unknown; stop: boolean }[] = [
  {
    name: 'N0 R-ATO-02 (R-1 wording)',
    text: "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.",
    when: { all: [L('f.mins_since_sim_swap', 'lte', 60), L('counterparty.is_new', 'eq', true), { any: [L('event.amount', 'gte', 50000), L('f.out_count_10m', 'gte', 1)] }] },
    then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true }, stop: true,
  },
  {
    name: 'outcome first, spoken list of three',
    text: `Hold it for the analysts as mule activity when all of these are true: the number of different sending accounts that made transfers to the same payee account in the 60 minutes before this one, not counting this one, is at least 3; the amount is less than 20000 Taka; and the transfer is sent by RTGS. Keep checking the rest.`,
    when: { all: [L('f.payers_60m', 'gte', 3), L('event.amount', 'lt', 20000), L('event.rail', 'eq', 'RTGS')] },
    then: { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false }, stop: false,
  },
  {
    name: 'either / or at top level with typed number',
    text: 'If either the payee is new equals the number 1 or the memo is missing or null, approve it with no fraud reason and keep checking the rest.',
    when: { any: [L('counterparty.is_new', 'eq', 1), L('event.memo', 'is_missing')] },
    then: { decision: 'APPROVE', reason: 'NONE', freeze: false }, stop: false,
  },
  {
    name: 'not over a group',
    text: 'Decline it as a dormant reactivation, and don\'t check any further rules, if it is not the case that both the customer was last active 30 days or less before tonight and the account was opened 365 days ago or more.',
    when: { not: { all: [L('event.customer.last_active_days', 'lte', 30), L('event.customer.account_age_days', 'gte', 365)] } },
    then: { decision: 'DECLINE', reason: 'DORMANT_REACTIVATION', freeze: false }, stop: true,
  },
  {
    name: 'card testing with filter amount',
    text: 'If the same card was used for 3 or more card payments of 100 Taka or less in the 10 minutes before this one, decline it as card testing and freeze the account, and don\'t check any further rules.',
    when: L('f.small_card_10m', 'gte', 3),
    then: { decision: 'DECLINE', reason: 'CARD_TESTING', freeze: true }, stop: true,
  },
  {
    name: 'device big payments (filter 10000)',
    text: 'If the number of earlier transfers or MFS cash-outs of 10000 Taka or more made from the same device in the 60 minutes before this one is at least 2, hold it for the analysts as mule activity, and keep checking the rest.',
    when: L('f.dev_big_60m', 'gte', 2),
    then: { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false }, stop: false,
  },
  {
    name: 'contains_any with Bangla and none-of list',
    text: 'If the memo contains any of these, ignoring case: "lottery", "পুরস্কার", "prize" and the merchant\'s country is none of these: "BD", hold it for the analysts as a social engineering scam, and keep checking the rest.',
    when: { all: [L('event.memo', 'contains_any', ['lottery', 'পুরস্কার', 'prize']), L('event.merchant.country', 'not_in', ['BD'])] },
    then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM', freeze: false }, stop: false,
  },
  {
    name: 'empty list and empty group',
    text: 'If both the segment is one of an empty list of values, which is never true, and all of an empty list of conditions are met, which is always true, decline it as mule activity and keep checking the rest.',
    when: { all: [L('event.customer.segment', 'in', []), { all: [] }] },
    then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: false }, stop: false,
  },
  {
    name: 'undefined window must read as missing',
    text: 'If the customer has failed to log in 2 or more times in the 50 minutes before this event, hold it for the analysts as an account takeover, and keep checking the rest.',
    when: 'UNKNOWN',
    then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false }, stop: false,
  },
  {
    name: 'sum including current',
    text: `If the total amount of ${OUT} from the same account in the 30 minutes before this one, including this one, is more than 100000 Taka, decline it as mule activity, and don't check any further rules.`,
    when: L('f.out_sum_30m_inc', 'gt', 100000),
    then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: false }, stop: true,
  },
  {
    name: 'sum excluding current',
    text: `If the total amount of ${OUT} from the same account in the 60 minutes before this one is at least 50000 Taka, hold it for the analysts as an account takeover, and keep checking the rest.`,
    when: L('f.out_sum_60m', 'gte', 50000),
    then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false }, stop: false,
  },
  {
    name: 'minutes since device change + new device equality',
    text: 'If the customer changed their device 15 minutes ago or less and the transfer is made from a device that is equal to the new device from the customer\'s latest device change, hold it for the analysts as an account takeover, and keep checking the rest.',
    when: { all: [L('f.mins_since_device_change', 'lte', 15), 'ANY'] },
    then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false }, stop: false,
  },
  {
    name: 'elderly + aged 60 or more + home geo',
    text: 'If three things come together: the customer is elderly, the customer is aged 60 or more, and the payment was made outside the customer\'s home city, hold it for the analysts as a social engineering scam, and keep checking the rest.',
    when: { all: [L('event.customer.segment', 'eq', 'ELDERLY'), L('event.customer.age_band', 'eq', '60+'), L('txn.geo_is_home', 'eq', false)] },
    then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM', freeze: false }, stop: false,
  },
  {
    name: 'pct of monthly avg, hour, balance',
    text: 'Decline it as an account takeover and keep checking the rest when any one of these is true: the amount is at least 300 percent of the customer\'s average monthly outgoing amount, the hour a clock in Dhaka showed is less than 5, or what the customer could still spend is no more than 1000 Taka.',
    when: { any: [L('txn.amount_pct_of_monthly_avg', 'gte', 300), L('txn.hour', 'lt', 5), L('account.balance', 'lte', 1000)] },
    then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: false }, stop: false,
  },
  {
    name: 'string-typed value for numeric fact',
    text: 'If the amount equals the string "7000", decline it as mule activity, and keep checking the rest.',
    when: L('event.amount', 'eq', '7000'),
    then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: false }, stop: false,
  },
  {
    name: 'cash-out agents distinct incl current',
    text: 'If the number of different agents that paid MFS cash-outs from the same account in the 90 minutes before this one, including this one, is 3 or more, hold it for the analysts as mule activity, and keep checking the rest.',
    when: L('f.agents_90m', 'gte', 3),
    then: { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false }, stop: false,
  },
  {
    name: 'confirmed fraud payee and mins since beneficiary add',
    text: 'If either the analysts have confirmed this payee as a fraudster or the customer added this payee as a beneficiary 10 minutes ago or less, decline it as mule activity, freeze the account, and don\'t check any further rules.',
    when: { any: [L('counterparty.confirmed_fraud', 'eq', true), L('counterparty.mins_since_beneficiary_add', 'lte', 10)] },
    then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: true }, stop: true,
  },
  {
    name: 'first seen days and merchant category list',
    text: 'If the customer first paid this payee 2 days ago or less, hold it for the analysts as a social engineering scam, and keep checking the rest.',
    when: L('counterparty.first_seen_days', 'lte', 2),
    then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM', freeze: false }, stop: false,
  },
  {
    name: 'failed logins 25',
    text: 'If the customer failed to log in at least 3 times in the 25 minutes before this event, hold it for the analysts as an account takeover, and keep checking the rest.',
    when: L('f.failed_25m', 'gte', 3),
    then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false }, stop: false,
  },
  {
    name: 'out count 60 (out_cnt_60m)',
    text: `If the account sent more than 5 ${OUT} in the 60 minutes before this one, hold it for the analysts as mule activity, and keep checking the rest.`,
    when: L('f.out_cnt_60m', 'gt', 5),
    then: { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false }, stop: false,
  },
  {
    name: 'merchant category in list, online entry',
    text: 'If both the merchant\'s category is one of "GAMING", "CRYPTO" or "GIFT_CARDS" and the card was used online, decline it as card testing, and keep checking the rest.',
    when: { all: [L('event.merchant.category', 'in', ['GAMING', 'CRYPTO', 'GIFT_CARDS']), L('event.entry_mode', 'eq', 'ONLINE')] },
    then: { decision: 'DECLINE', reason: 'CARD_TESTING', freeze: false }, stop: false,
  },
  {
    name: 'largest card payment in 30 minutes',
    text: 'If the largest amount among card payments with the same card in the 30 minutes before this one is less than 200 Taka and the amount is at least 5000 Taka, decline it as card testing, and don\'t check any further rules.',
    when: { all: [L('f.card_max_30m', 'lt', 200), L('event.amount', 'gte', 5000)] },
    then: { decision: 'DECLINE', reason: 'CARD_TESTING', freeze: false }, stop: true,
  },
  {
    name: 'last memo (latest transfer)',
    text: 'If the memo of the latest earlier transfer from the same account contains any of these, ignoring case: "urgent", hold it for the analysts as a social engineering scam, and keep checking the rest.',
    when: L('f.last_memo', 'contains_any', ['urgent']),
    then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM', freeze: false }, stop: false,
  },
  {
    name: 'unknown risk score',
    text: 'If the customer\'s risk score is more than 80, decline it as an account takeover, and keep checking the rest.',
    when: 'UNKNOWN',
    then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: false }, stop: false,
  },
  {
    name: 'two sentences, outcome last',
    text: 'Look for a transfer of at least 100000 Taka sent by NPSB to a payee this customer has never paid before. When that matches, hold it for the analysts as a social engineering scam and keep checking the rest.',
    when: 'ANY',
    then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM', freeze: false }, stop: false,
  },
];

function hasUnknown(c: any): boolean {
  if (!c || typeof c !== 'object') return false;
  if ('fact' in c) return /^(unknown|undefined):/.test(String(c.fact));
  return Object.values(c).some((v) => (Array.isArray(v) ? v.some(hasUnknown) : hasUnknown(v)));
}
function matches(got: any, exp: any): boolean {
  if (exp === 'ANY') return true;
  if (exp === 'UNKNOWN') return hasUnknown(got);
  if (Array.isArray(exp)) return Array.isArray(got) && got.length === exp.length && exp.every((e, i) => matches(got[i], e));
  if (exp && typeof exp === 'object') return got && typeof got === 'object' && Object.keys(exp).every((k) => matches(got[k], exp[k])) && Object.keys(got).length === Object.keys(exp).length;
  return got === exp;
}

for (const c of COMPILER_CASES) {
  test(`compile: ${c.name}`, () => {
    const p = parseRuleText(c.text);
    assert.deepEqual(p.then, c.then, 'outcome');
    assert.equal(p.stop, c.stop, 'stop');
    assert.ok(matches(p.when, c.when), `condition\n got: ${JSON.stringify(p.when)}\n exp: ${JSON.stringify(c.when)}`);
  });
}
