// Condition evaluation (Rule Language §1.3, §1.4) and ruleset evaluation (§1.2).

import { MISSING } from './features.ts';

export type Cond =
  | { fact: string; op: string; value?: unknown }
  | { all: Cond[] }
  | { any: Cond[] }
  | { not: Cond };

export interface CompiledRule {
  id: string;
  priority: number;
  enabled: boolean;
  when: Cond;
  then: { decision: 'APPROVE' | 'HOLD' | 'DECLINE'; reason: string; freeze: boolean };
  stop: boolean;
  text?: string;
}

export interface CompiledRuleset {
  version: string;
  default: { decision: string; reason: string };
  rules: CompiledRule[];      // sorted: priority asc, then id by code point; disabled kept but skipped
  factNames: string[];        // every fact read by an enabled rule
}

const jsonType = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);
const isNum = (v: unknown): v is number => typeof v === 'number';

/** Unicode NFC + lower-case, as contains_any requires. */
const norm = (s: string) => s.normalize('NFC').toLowerCase();

export function evalLeaf(fact: unknown, op: string, value: unknown): boolean {
  if (op === 'is_missing') return fact === MISSING || fact === null;
  if (fact === MISSING || fact === null) return false;
  switch (op) {
    case 'eq': return jsonType(fact) === jsonType(value) && fact === value;
    case 'neq': return jsonType(fact) === jsonType(value) && fact !== value;
    case 'gt': return isNum(fact) && isNum(value) && fact > value;
    case 'gte': return isNum(fact) && isNum(value) && fact >= value;
    case 'lt': return isNum(fact) && isNum(value) && fact < value;
    case 'lte': return isNum(fact) && isNum(value) && fact <= value;
    case 'in':
      return Array.isArray(value) && value.some((x) => jsonType(x) === jsonType(fact) && x === fact);
    case 'not_in':
      if (!Array.isArray(value)) return false;
      if (typeof fact === 'object') return false;
      return !value.some((x) => jsonType(x) === jsonType(fact) && x === fact);
    case 'contains_any': {
      if (typeof fact !== 'string' || !Array.isArray(value)) return false;
      const f = norm(fact);
      return value.some((x) => typeof x === 'string' && f.includes(norm(x)));
    }
  }
  return false;
}

export function evalCond(c: Cond, get: (fact: string) => unknown): boolean {
  if ('all' in c) return c.all.every((x) => evalCond(x, get));
  if ('any' in c) return c.any.some((x) => evalCond(x, get));
  if ('not' in c) return !evalCond(c.not, get);
  return evalLeaf(get(c.fact), c.op, c.value);
}

export function collectFacts(c: Cond, out: Set<string>): void {
  if ('all' in c) c.all.forEach((x) => collectFacts(x, out));
  else if ('any' in c) c.any.forEach((x) => collectFacts(x, out));
  else if ('not' in c) collectFacts(c.not, out);
  else out.add(c.fact);
}

/** Code-point order comparison (JS `<` compares UTF-16 code units). */
export function cmpCodePoint(a: string, b: string): number {
  const A = Array.from(a), B = Array.from(b);
  for (let i = 0; i < Math.min(A.length, B.length); i++) {
    const x = A[i].codePointAt(0)!, y = B[i].codePointAt(0)!;
    if (x !== y) return x - y;
  }
  return A.length - B.length;
}

export function finalizeRuleset(version: string, def: { decision: string; reason: string }, rules: CompiledRule[]): CompiledRuleset {
  const sorted = [...rules].sort((a, b) => a.priority - b.priority || cmpCodePoint(a.id, b.id));
  const facts = new Set<string>();
  for (const r of sorted) if (r.enabled) collectFacts(r.when, facts);
  return { version, default: def, rules: sorted, factNames: [...facts] };
}

const SEVERITY: Record<string, number> = { APPROVE: 0, HOLD: 1, DECLINE: 2 };

export interface RuleResult { decision: string; reasons: string[]; matched: string[]; freeze: boolean }

/**
 * Several rules may match when none of them stops evaluation. The PDFs do not spell out how
 * they combine; we take the most severe decision (DECLINE > HOLD > APPROVE) and the reasons of
 * the matched rules in evaluation order (deduplicated, NONE dropped unless nothing else).
 * REASON_MODE=winning restricts reasons to rules whose decision equals the final decision.
 */
export function evaluateRuleset(rs: CompiledRuleset, get: (fact: string) => unknown): RuleResult {
  const matched: CompiledRule[] = [];
  for (const r of rs.rules) {
    if (!r.enabled) continue;
    if (evalCond(r.when, get)) {
      matched.push(r);
      if (r.stop) break;
    }
  }
  if (matched.length === 0) {
    return { decision: rs.default.decision, reasons: [rs.default.reason], matched: [], freeze: false };
  }
  let decision = 'APPROVE';
  for (const r of matched) if (SEVERITY[r.then.decision] > SEVERITY[decision]) decision = r.then.decision;
  const mode = process.env.REASON_MODE ?? 'all';
  const reasons: string[] = [];
  for (const r of matched) {
    if (mode === 'winning' && r.then.decision !== decision) continue;
    if (r.then.reason !== 'NONE' && !reasons.includes(r.then.reason)) reasons.push(r.then.reason);
  }
  if (reasons.length === 0) reasons.push('NONE');
  const freeze = decision === 'DECLINE' && matched.some((r) => r.then.decision === 'DECLINE' && r.then.freeze);
  return { decision, reasons, matched: matched.map((r) => r.id), freeze };
}
