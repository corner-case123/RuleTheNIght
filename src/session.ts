// One simulated night: sequencer (ordering, duplicates, gaps), ledger, rule engine glue.

import { MONEY_IN, MONEY_OUT, ValidationError } from './validate.ts';
import { parseTs } from './time.ts';
import { FEATURES, BUILTINS, computeFeature, computeBuiltin, getPath, MISSING, type Ev } from './features.ts';
import { evaluateRuleset, type CompiledRuleset } from './evaluator.ts';
import { compileRulesetSmart } from './compiler.ts';
import { llmBudgetMs } from './llm.ts';

/** True while the WAL is replayed at boot: rules then come from the parser and the persisted LLM cache only. */
export const replayMode = { on: false };

export interface Reply { status: number; body: any }

const ACK = () => ({ decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] });

/** Stable JSON (sorted keys) of the event without received_at: the identity used for duplicate detection. */
export function payloadHash(ev: Ev): string {
  const canon = (v: any): string => {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
    return '{' + Object.keys(v).filter((k) => k !== 'received_at' && !k.startsWith('__')).sort()
      .map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  };
  return canon(ev);
}

interface Pending { ev: Ev; hash: string; arrived: number; waiters: ((r: Reply) => void)[] }
interface Hold { acct: string; amount: number; to: string | null; open: boolean }

export class Session {
  id: string;
  gapMs: number;
  holdCap: number;
  accounts = new Map<string, { customer_id: string }>();
  available = new Map<string, number>();
  frozen = new Set<string>();
  holds = new Map<number, Hold>();
  holdsUsed = new Map<string, number>();
  fraudPayees = new Set<string>();
  history: Ev[] = [];
  bySeq = new Map<number, Ev>();
  ruleset: CompiledRuleset;
  /** Set while an LLM compile for this night is running: later events of this night wait, in order. */
  blocked = false;
  private startLater: Promise<CompiledRuleset> | null = null;

  next = 1;
  done = new Map<number, { hash: string; reply: Reply }>();
  pending = new Map<number, Pending>();
  givenUp = new Set<number>();
  gapTimer: NodeJS.Timeout | null = null;
  lastActive = Date.now();
  onProcessed?: (sid: string, seq: number, ev: Ev | null) => void;

  constructor(start: Ev) {
    this.id = start.session_id;
    const cfg = start.config;
    this.gapMs = cfg.gap_timeout_ms;
    this.holdCap = cfg.hold_capacity_per_hour;
    for (const a of cfg.accounts) {
      this.accounts.set(a.account_id, { customer_id: a.customer_id });
      this.available.set(a.account_id, a.balance);
    }
    const c = compileRulesetSmart(cfg.rules, !replayMode.on);
    this.ruleset = c.now;
    this.startLater = c.later;
  }

  // ---------------------------------------------------------------- sequencer
  submit(ev: Ev): Reply | Promise<Reply> {
    this.lastActive = Date.now();
    const seq: number = ev.seq;
    const hash = payloadHash(ev);
    const d = this.done.get(seq);
    if (d) return d.hash === hash ? d.reply : { status: 409, body: { error: 'PAYLOAD_MISMATCH' } };
    const p = this.pending.get(seq);
    if (p) {
      if (p.hash !== hash) return { status: 409, body: { error: 'PAYLOAD_MISMATCH' } };
      return new Promise((res) => p.waiters.push(res));
    }
    if (seq < this.next || this.givenUp.has(seq)) return { status: 409, body: { error: 'STALE_SEQ' } };
    const prom = new Promise<Reply>((res) => {
      this.pending.set(seq, { ev, hash, arrived: Date.now(), waiters: [res] });
    });
    this.drain();
    return prom;
  }

  private drain(): void {
    while (!this.blocked && this.pending.has(this.next)) {
      const p = this.pending.get(this.next)!;
      this.pending.delete(this.next);
      let reply: Reply;
      try {
        reply = this.process(p.ev);
      } catch (err) {
        console.error('process error', this.id, p.ev.seq, err);
        reply = { status: 200, body: this.safeFallback(p.ev) };
      }
      this.done.set(this.next, { hash: p.hash, reply });
      this.onProcessed?.(this.id, this.next, p.ev);
      for (const w of p.waiters) w(reply);
      this.next++;
    }
    if (this.gapTimer) { clearTimeout(this.gapTimer); this.gapTimer = null; }
    if (this.blocked) return; // the gap clock restarts when the rules are ready
    if (this.pending.size > 0) {
      // The oldest blocked arrival decides how long we have already waited for the gap.
      let oldest = Infinity;
      for (const p of this.pending.values()) oldest = Math.min(oldest, p.arrived);
      const wait = Math.max(50, oldest + this.gapMs - Date.now());
      this.gapTimer = setTimeout(() => this.giveUp(), wait);
    }
  }

  private giveUp(): void {
    this.gapTimer = null;
    if (this.blocked) return;
    if (this.pending.size === 0 || this.pending.has(this.next)) { this.drain(); return; }
    const minP = Math.min(...this.pending.keys());
    for (let s = this.next; s < minP; s++) { this.givenUp.add(s); this.onProcessed?.(this.id, s, null); }
    this.next = minP;
    this.drain();
  }

  /** Holds this night's later events until the LLM-assisted ruleset is ready (bounded by the LLM time budget). */
  private awaitRules(p: Promise<CompiledRuleset>): void {
    this.blocked = true;
    let settled = false;
    const release = () => { if (settled) return; settled = true; clearTimeout(watchdog); this.blocked = false; this.drain(); };
    // Watchdog: the LLM budget already bounds the wait; this only guards against a promise that never settles.
    // A late answer after it fires is ignored for this night, so its decisions stay consistent.
    const watchdog = setTimeout(release, llmBudgetMs() + 1500);
    p.then((rs) => { if (!settled && rs) this.ruleset = rs; }, (e) => console.error('rules wait failed', e)).finally(release);
  }

  /** Replays a stored log line on boot (WAL). */
  replay(seq: number, ev: Ev | null): void {
    if (ev === null) { this.givenUp.add(seq); this.next = Math.max(this.next, seq + 1); return; }
    const hash = payloadHash(ev); // before processing, exactly like a live arrival
    const reply = this.process(ev);
    this.done.set(seq, { hash, reply });
    this.next = Math.max(this.next, seq + 1);
  }

  private safeFallback(ev: Ev): any {
    if (MONEY_IN.has(ev.type) || MONEY_OUT.has(ev.type)) {
      return { decision: 'APPROVE', reason_codes: ['NONE'], matched_rules: [], actions: [],
        balance_after: this.available.get(ev.account_id) ?? 0, facts: {}, explanation: 'internal fallback' };
    }
    return ACK();
  }

  // ---------------------------------------------------------------- processing (in seq order)
  private process(ev: Ev): Reply {
    let body: any;
    switch (ev.type) {
      case 'SESSION_START':
        if (this.startLater && !replayMode.on) this.awaitRules(this.startLater);
        this.startLater = null;
        body = ACK();
        break;
      case 'RULES_UPDATE':
        try {
          const c = compileRulesetSmart(ev.rules, !replayMode.on);
          this.ruleset = c.now;
          if (c.later) this.awaitRules(c.later);
        } catch (e) { console.error('compile failed; keeping previous ruleset', e); }
        body = ACK();
        break;
      case 'ANALYST_VERDICT':
        this.verdict(ev);
        body = ACK();
        break;
      default:
        if (MONEY_IN.has(ev.type)) body = this.moneyIn(ev);
        else if (MONEY_OUT.has(ev.type)) body = this.moneyOut(ev);
        else body = ACK();
    }
    this.history.push(ev);
    this.bySeq.set(ev.seq, ev);
    return { status: 200, body };
  }

  private moneyIn(ev: Ev): any {
    const bal = this.available.get(ev.account_id)! + ev.amount;
    this.available.set(ev.account_id, bal);
    return { decision: 'APPROVE', reason_codes: ['NONE'], matched_rules: [], actions: [], balance_after: bal,
      explanation: `APPROVE: incoming ${ev.type} of ${ev.amount} credited; no rules apply to money coming in.` };
  }

  private moneyOut(ev: Ev): any {
    const acct = ev.account_id;
    const before = this.available.get(acct)!;
    if (this.frozen.has(acct)) {
      return { decision: 'DECLINE', reason_codes: ['ACCOUNT_FROZEN'], matched_rules: [], actions: [], balance_after: before,
        facts: {}, explanation: `DECLINE: account ${acct} is frozen.` };
    }
    if (before < ev.amount) {
      return { decision: 'DECLINE', reason_codes: ['INSUFFICIENT_FUNDS'], matched_rules: [], actions: [], balance_after: before,
        facts: {}, explanation: `DECLINE: available balance ${before} is lower than amount ${ev.amount}.` };
    }

    // Step 4: rule engine. Facts are computed lazily and memoised per event.
    const memo = new Map<string, unknown>();
    const ctx = { availableBefore: before, fraudPayees: this.fraudPayees, history: this.history };
    const get = (name: string): unknown => {
      if (memo.has(name)) return memo.get(name);
      let v: unknown;
      if (name.startsWith('event.')) v = getPath(ev, name.slice(6));
      else if (FEATURES.has(name)) v = computeFeature(FEATURES.get(name)!, ev, this.history);
      else if (BUILTINS.has(name)) v = computeBuiltin(name, ev, ctx);
      else v = MISSING; // anything the keyword table does not define
      memo.set(name, v);
      return v;
    };
    const res = evaluateRuleset(this.ruleset, get);
    const facts: Record<string, unknown> = {};
    for (const n of this.ruleset.factNames) {
      if (FEATURES.has(n) || BUILTINS.has(n)) { const v = get(n); facts[n] = v === MISSING ? null : v; }
    }

    let decision = res.decision;
    let reasons = res.reasons;
    // Step 5: hold capacity per Dhaka clock hour of the event.
    const bucket = parseTs(ev.ts)!.hourBucket;
    if (decision === 'HOLD' && (this.holdsUsed.get(bucket) ?? 0) >= this.holdCap) {
      decision = 'APPROVE';
      reasons = ['HOLD_CAPACITY_EXCEEDED'];
    }
    // Step 6: freeze.
    const actions: any[] = [];
    if (decision === 'DECLINE' && res.freeze) {
      actions.push({ type: 'FREEZE', account_id: acct });
      this.frozen.add(acct);
    }
    // Step 7: money effect.
    const internalTo = ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' ? ev.counterparty.account_id : null;
    if (decision === 'APPROVE') {
      this.available.set(acct, before - ev.amount);
      if (internalTo) this.available.set(internalTo, this.available.get(internalTo)! + ev.amount);
    } else if (decision === 'HOLD') {
      this.available.set(acct, before - ev.amount);
      this.holds.set(ev.seq, { acct, amount: ev.amount, to: internalTo, open: true });
      this.holdsUsed.set(bucket, (this.holdsUsed.get(bucket) ?? 0) + 1);
    }
    const after = this.available.get(acct)!;
    const factStr = Object.entries(facts).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ');
    const why = res.matched.length ? `by ${res.matched.join(', ')} (${res.reasons.join(', ')})` : `by default rule (${res.reasons.join(', ')})`;
    const explanation = reasons[0] === 'HOLD_CAPACITY_EXCEEDED'
      ? `APPROVE: rules said HOLD ${why} but this hour's analyst capacity (${this.holdCap}) is used up; facts: ${factStr}.`
      : `${decision} ${why}${actions.length ? ', account frozen' : ''}; facts: ${factStr || 'none'}.`;
    return { decision, reason_codes: reasons, matched_rules: res.matched, actions, balance_after: after, facts, explanation };
  }

  private verdict(ev: Ev): void {
    const ref = this.bySeq.get(ev.ref_seq);
    const h = this.holds.get(ev.ref_seq);
    if (h && h.open) {
      h.open = false;
      if (ev.verdict === 'FRAUD') this.available.set(h.acct, this.available.get(h.acct)! + h.amount);
      else if (h.to) this.available.set(h.to, this.available.get(h.to)! + h.amount);
    }
    if (ev.verdict === 'FRAUD' && ref && ref.type === 'TRANSFER') this.fraudPayees.add(ref.counterparty.account_id);
  }
}

/** Account checks that need the night's config (Problem Statement §8.4 UNKNOWN_ACCOUNT). */
export function checkAccounts(s: Session, ev: Ev): void {
  if (!MONEY_IN.has(ev.type) && !MONEY_OUT.has(ev.type)) return;
  if (!s.accounts.has(ev.account_id)) throw new ValidationError(400, 'UNKNOWN_ACCOUNT');
  if (ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' && !s.accounts.has(ev.counterparty.account_id)) {
    throw new ValidationError(400, 'UNKNOWN_ACCOUNT');
  }
}
