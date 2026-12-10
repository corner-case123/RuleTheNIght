// Every feature keyword of the table, described the way the desk names facts ("by meaning, with enough
// detail that exactly one keyword fits"), each inside a full rule. Also extra structure/outcome forms.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRuleText } from '../src/compiler.ts';

const OUT = 'outgoing payments (transfers, MFS cash-outs, card payments or bill payments)';
const wrap = (cond: string) => `If ${cond}, hold it for the analysts as mule activity, and keep checking the rest.`;

export const FEATURE_PHRASES: [string, string, string, number][] = [
  // [phrase (with operator), expected keyword, op, value]
  ['the number of different agents that paid out MFS cash-outs from the same account in the 90 minutes before this one, including this one, is at least 2', 'f.agents_90m', 'gte', 2],
  ['the number of earlier bill payments from the same account in the 20 minutes before this one is 2 or more', 'f.bills_20m', 'gte', 2],
  ['the number of earlier card payments with the same card in the 30 minutes before this one is more than 4', 'f.card_30m', 'gt', 4],
  ['the number of earlier card payments with the same card in the 5 minutes before this one is at least 2', 'f.card_cnt_5m', 'gte', 2],
  ['the number of earlier card payments with the same card in the 10 minutes before this one is at least 3', 'f.card_count_10m', 'gte', 3],
  ['the largest amount among card payments with the same card in the 120 minutes before this one, including this one, is 20000 Taka or more', 'f.card_max_120m', 'gte', 20000],
  ['the largest amount among earlier card payments with the same card in the 30 minutes before this one is less than 300 Taka', 'f.card_max_30m', 'lt', 300],
  ['the number of earlier card payments with the same card in the 15 minutes before this one is at least 5', 'f.card_txn_15m', 'gte', 5],
  ['the number of earlier MFS cash-outs by the same customer in the 60 minutes before this one is at least 3', 'f.cash_count_60m', 'gte', 3],
  ['the largest amount among earlier MFS cash-outs from the same account in the 45 minutes before this one is less than 1000 Taka', 'f.cash_max_45m', 'lt', 1000],
  ['the number of earlier MFS cash-outs from the same account in the 10 minutes before this one is 2 or more', 'f.cashouts_10m', 'gte', 2],
  ['the number of different accounts that sent transfers to the same payee account in the 30 minutes before this one, including this one, is at least 3', 'f.cp_senders_30m', 'gte', 3],
  ['the total amount of the earlier transfers or logins of the same customer in the 60 minutes before this one is more than 50000 Taka', 'f.cust_amt_60m', 'gt', 50000],
  ['the number of earlier transfers or MFS cash-outs of 10000 Taka or more from the same device in the 60 minutes before this one is at least 2', 'f.dev_big_60m', 'gte', 2],
  ['the number of earlier failed logins on the same device in the 30 minutes before this one is at least 3', 'f.dev_fail_30m', 'gte', 3],
  ['the number of different customers seen in earlier logins or transfers on the same device in the 60 minutes before this one is at least 2', 'f.dev_people_60m', 'gte', 2],
  ['the number of different devices used in the customer\'s earlier logins in the 60 minutes before this one is 3 or more', 'f.devices_60m', 'gte', 3],
  ['the customer failed to log in 2 or more times in the 25 minutes before this one', 'f.failed_25m', 'gte', 2],
  ['the customer failed to log in at least 2 times in the 20 minutes before this one', 'f.failed_logins_20m', 'gte', 2],
  ['the customer had 4 or more failed logins in the 60 minutes before this one', 'f.failed_logins_60m', 'gte', 4],
  ['the number of minutes since the customer\'s latest failed login is 5 or less', 'f.mins_since_fail', 'lte', 5],
  ['the customer\'s latest successful login was 2 minutes ago or less', 'f.mins_since_login', 'lte', 2],
  ['the account\'s latest earlier outgoing payment (a transfer, MFS cash-out, card payment or bill payment) was 1 minutes ago or less', 'f.mins_since_out', 'lte', 1],
  ['the customer\'s password was reset 30 minutes ago or less', 'f.mins_since_reset', 'lte', 30],
  ['the customer\'s latest SIM swap was less than 120 minutes ago', 'f.mins_since_sim_swap', 'lt', 120],
  ['the customer\'s latest device change happened 10 minutes ago or less', 'f.mins_since_device_change', 'lte', 10],
  [`the number of earlier ${OUT} from the same account in the 60 minutes before this one is at least 6`, 'f.out_cnt_60m', 'gte', 6],
  [`the account made 2 or more ${OUT} in the 15 minutes before this one`, 'f.out_count_15m', 'gte', 2],
  [`the account made 3 or more ${OUT} in the 20 minutes before this one`, 'f.out_count_20m', 'gte', 3],
  [`the account made at least 4 ${OUT} in the 25 minutes before this one`, 'f.out_count_25m', 'gte', 4],
  ['the total amount of earlier transfers from the same account to payees the customer had never paid before, in the 90 minutes before this one, is at least 100000 Taka', 'f.out_new_sum_90m', 'gte', 100000],
  [`the total amount of ${OUT} from the same account in the 15 minutes before this one is more than 30000 Taka`, 'f.out_sum_15m', 'gt', 30000],
  [`the total amount of ${OUT} from the same account in the 90 minutes before this one is more than 30000 Taka`, 'f.out_sum_90m', 'gt', 30000],
  ['the number of different accounts that sent earlier transfers to the same payee account in the 60 minutes before this one is at least 4', 'f.payers_60m', 'gte', 4],
  ['the number of different accounts that sent transfers to the same payee account in the 15 minutes before this one, including this one, is at least 3', 'f.senders_15m', 'gte', 3],
  ['the number of different accounts that sent transfers to the same payee account in the 60 minutes before this one, including this one, is at least 5', 'f.senders_to_cp_60m', 'gte', 5],
  ['the largest amount among earlier transfers from the same account in the 60 minutes before this one is less than 500 Taka', 'f.tr_max_60m', 'lt', 500],
];

for (const [phrase, kw, op, value] of FEATURE_PHRASES) {
  test(`feature phrase -> ${kw}`, () => {
    const p = parseRuleText(wrap(phrase));
    assert.deepEqual(p.when, { fact: kw, op, value }, JSON.stringify(p.when));
  });
}

const latest: [string, string, string, unknown][] = [
  ['the memo of the latest earlier transfer or MFS cash-out from the same account contains any of these, ignoring case: "gift"', 'f.last_out_memo', 'contains_any', ['gift']],
  ['the method of the customer\'s latest earlier password reset is equal to "CALL_CENTER"', 'f.last_reset_method', 'eq', 'CALL_CENTER'],
  ['the new device from the customer\'s latest device change is equal to "D-9"', 'f.new_device', 'eq', 'D-9'],
  ['the memo of the latest earlier transfer from the same account is missing or null', 'f.last_memo', 'is_missing', undefined],
];
for (const [phrase, kw, op, value] of latest) {
  test(`latest-value phrase -> ${kw}`, () => {
    const p = parseRuleText(wrap(phrase));
    const exp = op === 'is_missing' ? { fact: kw, op } : { fact: kw, op, value };
    assert.deepEqual(p.when, exp, JSON.stringify(p.when));
  });
}

const structures: { name: string; text: string; when: unknown; then: unknown; stop: boolean }[] = [
  {
    name: 'any one of these, outcome first, stop in second sentence',
    text: 'Decline it as an account takeover when any one of these is true: the customer\'s SIM was swapped 10 minutes ago or less, the customer\'s password was reset 10 minutes ago or less, or the customer\'s latest device change happened 10 minutes ago or less. Once that matches, don\'t check any further rules.',
    when: { any: [{ fact: 'f.mins_since_sim_swap', op: 'lte', value: 10 }, { fact: 'f.mins_since_reset', op: 'lte', value: 10 }, { fact: 'f.mins_since_device_change', op: 'lte', value: 10 }] },
    then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: false }, stop: true,
  },
  {
    name: 'both ... and either ... or',
    text: 'If both the transfer is sent by RTGS and either the amount is at least 500000 Taka or the payee\'s bank is equal to "Unknown Bank", hold it for the analysts as mule activity, and keep checking the rest.',
    when: { all: [{ fact: 'event.rail', op: 'eq', value: 'RTGS' }, { any: [{ fact: 'event.amount', op: 'gte', value: 500000 }, { fact: 'event.counterparty.bank', op: 'eq', value: 'Unknown Bank' }] }] },
    then: { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false }, stop: false,
  },
  {
    name: 'rail list, segment none-of, boolean true',
    text: 'If all of these are true: the rail is one of NPSB or BEFTN, the customer\'s segment is none of these: "STUDENT", and whether the payee is new is true, approve it with no fraud reason, and don\'t check any further rules.',
    when: { all: [{ fact: 'event.rail', op: 'in', value: ['NPSB', 'BEFTN'] }, { fact: 'event.customer.segment', op: 'not_in', value: ['STUDENT'] }, { fact: 'counterparty.is_new', op: 'eq', value: true }] },
    then: { decision: 'APPROVE', reason: 'NONE', freeze: false }, stop: true,
  },
  {
    name: 'neq with something other than + biller category',
    text: 'If the bill\'s biller category is something other than "ELECTRICITY" and the amount is more than 20000 Taka, hold it for the analysts as a social engineering scam, and keep checking the rest.',
    when: { all: [{ fact: 'event.biller_category', op: 'neq', value: 'ELECTRICITY' }, { fact: 'event.amount', op: 'gt', value: 20000 }] },
    then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM', freeze: false }, stop: false,
  },
  {
    name: 'negative number and account age',
    text: 'If the account was opened 7 days ago or less and the amount is more than -5 Taka, decline it as mule activity, and keep checking the rest.',
    when: { all: [{ fact: 'event.customer.account_age_days', op: 'lte', value: 7 }, { fact: 'event.amount', op: 'gt', value: -5 }] },
    then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: false }, stop: false,
  },
  {
    name: 'dormant: last active days',
    text: 'If the customer was last active 180 days or more before tonight and the amount is at least 20000 Taka, decline it as a dormant reactivation, freeze the account, and don\'t check any further rules.',
    when: { all: [{ fact: 'event.customer.last_active_days', op: 'gte', value: 180 }, { fact: 'event.amount', op: 'gte', value: 20000 }] },
    then: { decision: 'DECLINE', reason: 'DORMANT_REACTIVATION', freeze: true }, stop: true,
  },
  {
    name: 'POS entry and merchant country',
    text: 'If the card was used at a point of sale and the merchant\'s country is not equal to "BD", hold it for the analysts as card testing, and keep checking the rest.',
    when: { all: [{ fact: 'event.entry_mode', op: 'eq', value: 'POS' }, { fact: 'event.merchant.country', op: 'neq', value: 'BD' }] },
    then: { decision: 'HOLD', reason: 'CARD_TESTING', freeze: false }, stop: false,
  },
  {
    name: 'event type is a cash-out + geo string',
    text: 'If it is an MFS cash-out and it was made in "Cox\'s Bazar", hold it for the analysts as mule activity, and keep checking the rest.',
    when: { all: [{ fact: 'event.type', op: 'eq', value: 'MFS_CASHOUT' }, { fact: 'event.geo', op: 'eq', value: "Cox's Bazar" }] },
    then: { decision: 'HOLD', reason: 'MULE_ACTIVITY', freeze: false }, stop: false,
  },
];
for (const c of structures) {
  test(`structure: ${c.name}`, () => {
    const p = parseRuleText(c.text);
    assert.deepEqual(p.then, c.then);
    assert.equal(p.stop, c.stop);
    assert.deepEqual(p.when, c.when, JSON.stringify(p.when));
  });
}
