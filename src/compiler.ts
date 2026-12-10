// Deterministic compiler: spoken English rule text -> exact rule (Rule Language §1.1, §1.7).
//
// Pipeline per text:
//   1. normalise quotes/whitespace, protect "quoted strings" as «qN» tokens
//   2. extract the outcome (decision / reason / freeze / stop) from the fixed outcome words
//   3. strip the outcome phrases, keep the condition sentence
//   4. protect multi-word operators and lists as tokens («gte 60», «in», «list3», «types:...», «missing»)
//   5. recursive-descent over the structure words (both/either/all of these/N things/it is not the case that)
//   6. each leaf clause -> fact keyword (signature matching against the keyword table) + operator + value
// A clause the table clearly does not define (e.g. an unlisted window) becomes an `undefined:` fact; a clause the
// parser could not read becomes `unknown:`. Both read as missing. `unknown:` and missing outcome words are
// reported as issues, and only then is the Gemini fallback (llm.ts) asked for the rule.

import { FEATURE_SPECS, OUT4, type FeatureSpec } from './features.ts';
import { finalizeRuleset, type Cond, type CompiledRule, type CompiledRuleset } from './evaluator.ts';
import { llmCached, llmCompile, llmEnabled, type RuleOut } from './llm.ts';

export interface ParsedRule { when: Cond; then: { decision: 'APPROVE' | 'HOLD' | 'DECLINE'; reason: string; freeze: boolean }; stop: boolean; issues?: string[] }

const REASONS: [RegExp, string][] = [
  [/account takeover/, 'ACCOUNT_TAKEOVER'],
  [/mule activity/, 'MULE_ACTIVITY'],
  [/social engineering scam/, 'SOCIAL_ENGINEERING_SCAM'],
  [/card testing/, 'CARD_TESTING'],
  [/dormant reactivation/, 'DORMANT_REACTIVATION'],
  [/no fraud reason/, 'NONE'],
];
const REASON_ALT = 'account takeover|mule activity|social engineering scam|card testing|dormant reactivation';

const cache = new Map<string, ParsedRule>();

/** Parser result for one text, with the LLM's validated answer substituted when the parser had issues. */
function ruleFor(text: string): ParsedRule {
  let p: ParsedRule;
  try {
    p = parseRuleText(text);
  } catch (e) {
    console.error('rule parse failed', e);
    p = { when: { any: [] }, then: { decision: 'APPROVE', reason: 'NONE', freeze: false }, stop: false, issues: ['exception'] };
  }
  if (p.issues?.length) {
    const l = llmCached(text);
    if (l) return mergeLlm(p, l);
  }
  return p;
}

/** The parser keeps the outcome parts it read with certainty (they use fixed words); the LLM supplies the rest. */
function mergeLlm(p: ParsedRule, l: RuleOut): ParsedRule {
  const iss = new Set(p.issues ?? []);
  const decision = iss.has('no-decision') ? l.then.decision : p.then.decision;
  const reason = iss.has('no-reason') ? l.then.reason : p.then.reason;
  const freeze = decision === 'DECLINE' && (iss.has('no-decision') ? l.then.freeze : p.then.freeze);
  const stop = iss.has('no-stop-word') ? l.stop : p.stop;
  // Outcome-only issues: the parser read the whole condition with confidence, so keep it.
  const condIssue = [...iss].some((i) => !/^no-(?:decision|reason|stop-word)$/.test(i));
  return { when: condIssue ? l.when : p.when, then: { decision, reason, freeze }, stop };
}

export function compileRuleset(rs: any): CompiledRuleset {
  const rules: CompiledRule[] = [];
  for (const r of rs.rules ?? []) {
    const p = ruleFor(String(r.text ?? ''));
    rules.push({ id: r.id, priority: r.priority, enabled: r.enabled !== false, when: p.when, then: p.then, stop: p.stop, text: r.text });
  }
  return finalizeRuleset(rs.version, rs.default, rules);
}

/**
 * `now`: the ruleset from the parser (and any cached LLM answers). `later`: present only when some enabled
 * rule needs the LLM and no answer is cached yet; resolves (never rejects) to the improved ruleset.
 */
export function compileRulesetSmart(rs: any, allowLlm = true): { now: CompiledRuleset; later: Promise<CompiledRuleset> | null } {
  const now = compileRuleset(rs);
  if (!allowLlm || !llmEnabled()) return { now, later: null };
  const need = new Set<string>();
  for (const r of rs.rules ?? []) {
    if (r.enabled === false) continue;
    const text = String(r.text ?? '');
    const p = ruleFor(text);
    if (p.issues?.length && llmCached(text) === undefined) need.add(text);
  }
  if (need.size === 0) return { now, later: null };
  const later = Promise.all([...need].map((t) => llmCompile(t)))
    .then(() => compileRuleset(rs))
    .catch((e) => { console.error('llm compile failed', e); return now; });
  return { now, later };
}

// ------------------------------------------------------------------------------------------ entry
export function parseRuleText(text: string): ParsedRule {
  const hit = cache.get(text);
  if (hit) return hit;
  const quotes: string[] = [];
  let s = text.normalize('NFC')
    .replace(/[‘’ʼ′]/g, "'")
    .replace(/[“”″]/g, '"')
    .replace(/[–—]/g, '-');
  s = s.replace(/"([^"]*)"/g, (_m, q) => { quotes.push(q); return ` «q${quotes.length - 1}» `; });
  let l = s.toLowerCase().replace(/\s+/g, ' ').trim();

  const issues: string[] = [];
  const then = extractOutcome(l, issues);
  const stop = /(don'?t|do not|never) (check|evaluate|look at) any (further|more|other|later) rules|no further rules/.test(l);
  if (!stop && !/(keep|continue|carry on|go on) (checking|evaluating|looking at)/.test(l)) issues.push('no-stop-word');
  const cond = extractConditionText(l);
  const ctx: Ctx = { quotes, lists: [], issues };
  const prot = protect(cond, ctx);
  const when = parseTop(prot, ctx);
  const unk = new Set<string>();
  collectFactNames(when, unk);
  for (const f of unk) if (f.startsWith('unknown:')) issues.push('unmapped: ' + f.slice(8, 90));
  const isEmpty = ('all' in when && when.all.length === 0) || ('any' in when && when.any.length === 0);
  if (isEmpty && !/empty list/.test(l)) issues.push('empty-condition');
  const out: ParsedRule = { when, then, stop, issues };
  cache.set(text, out);
  return out;
}

function collectFactNames(c: Cond, out: Set<string>): void {
  if ('all' in c) c.all.forEach((x) => collectFactNames(x, out));
  else if ('any' in c) c.any.forEach((x) => collectFactNames(x, out));
  else if ('not' in c) collectFactNames(c.not, out);
  else out.add(c.fact);
}

// ------------------------------------------------------------------------------------------ outcome
function extractOutcome(l: string, issues: string[] = []): ParsedRule['then'] {
  const dm = [...l.matchAll(/\b(approve|approved|approving|hold|held|holding|decline|declined|declining)\b( it| this| the (?:payment|transaction|event|transfer))?/g)];
  const toD = (w: string) => (w.startsWith('appro') ? 'APPROVE' : w.startsWith('decl') ? 'DECLINE' : 'HOLD') as 'APPROVE' | 'HOLD' | 'DECLINE';
  let decision: 'APPROVE' | 'HOLD' | 'DECLINE' = 'APPROVE';
  if (dm.length) decision = toD((dm.find((m) => m[2]) ?? dm[dm.length - 1])[1]);
  else issues.push('no-decision');
  let reason = 'NONE';
  const reasonHits: { idx: number; code: string; strong: boolean }[] = [];
  for (const [re, code] of REASONS) {
    const g = new RegExp(re.source, 'g');
    for (const m of l.matchAll(g)) {
      const before = l.slice(Math.max(0, m.index! - 8), m.index!);
      reasonHits.push({ idx: m.index!, code, strong: /(as an? |as |with )$/.test(before) });
    }
  }
  if (reasonHits.length) reason = (reasonHits.find((h) => h.strong) ?? reasonHits[0]).code;
  else issues.push('no-reason');
  const freeze = /freez\w*\s+(the|their|this|that)\s+account/.test(l);
  return { decision, reason, freeze };
}

function extractConditionText(l: string): string {
  let s = ' ' + l + ' ';
  const kill: RegExp[] = [
    /,?\s*(?:and\s+|then\s+|also\s+)?(?:don'?t|do not|never) (?:check|evaluate|look at) any (?:further|more|other|later) rules(?: after (?:this|that)(?: one)?)?/g,
    /,?\s*(?:and\s+|then\s+|also\s+)?(?:keep|continue|carry on) (?:checking|evaluating) (?:the )?(?:rest|remaining rules|other rules)(?: of the rules)?/g,
    /,?\s*(?:and\s+|then\s+|also\s+)?freez\w*\s+(?:the|their|this|that)\s+account/g,
    new RegExp(`,?\\s*(?:and\\s+|then\\s+|we\\s+should\\s+|you\\s+should\\s+|please\\s+|just\\s+)?(?:approve|hold|decline)\\s+(?:it|this|the (?:payment|transaction|event|transfer))(?:\\s+for (?:the )?analysts?(?: to review)?)?(?:\\s+(?:as (?:an? )?(?:${REASON_ALT})|with no fraud reason))?`, 'g'),
    new RegExp(`,?\\s*(?:and\\s+|then\\s+)?(?:it|this|the (?:payment|transaction|event|transfer))\\s+(?:should|must|will|is to|gets?)\\s+(?:be\\s+)?(?:approved|held|declined)(?:\\s+for (?:the )?analysts?(?: to review)?)?(?:\\s+(?:as (?:an? )?(?:${REASON_ALT})|with no fraud reason))?`, 'g'),
    new RegExp(`,?\\s*(?:as (?:an? )?(?:${REASON_ALT})|with no fraud reason)`, 'g'),
    /\b(?:once|if|when|after) (?:that|it|this|the rule|all of that|all that) (?:matches|happens|is found|is the case|applies|holds)\b,?/g,
    /\bin (?:that|this) case\b,?/g,
    /\bif so\b,?/g,
  ];
  for (const re of kill) s = s.replace(re, ' . ');
  // Pick the sentence that carries the condition: the one with the most content.
  const sentences = s.split(/\.\s+|\.$|!\s+/).map(cleanEdges).filter((x) => x.length > 0);
  let best = '';
  for (const x of sentences) if (x.length > best.length) best = x;
  return best;
}

function cleanEdges(x: string): string {
  let s = x.trim();
  for (let i = 0; i < 6; i++) {
    const before = s;
    s = s.replace(/^[,;:\s]+|[,;:\s]+$/g, '')
      .replace(/^(?:and|then|so|also|but|now|well)\b\s*/, '')
      .replace(/\s*\b(?:and|then|or)$/, '')
      .replace(/^(?:look for|check for|check whether|check if|watch for|we want|flag)\b\s*/, '')
      .replace(/^(?:if|when|whenever|in case|provided that|where|whereby)\b\s*/, '')
      .replace(/^(?:the )?(?:payment|transaction|event)?\s*(?:matches )?(?:if|when)\b\s*/, '');
    if (s === before) break;
  }
  return s.trim();
}

// ------------------------------------------------------------------------------------------ protection
interface Ctx { quotes: string[]; lists: string[][]; issues?: string[] }

const KIND = String.raw`(?:transfers?|mfs[ -]?cash-?outs?|cash-?outs?|card payments?|bill payments?|log-?ins?|login attempts?)`;
const ART = String.raw`(?:(?:an?|the)\s+)?`;
const KIND_LIST = new RegExp(`${ART}${KIND}(?:\\s*,\\s*(?:(?:or|and)\\s+)?${ART}${KIND}|\\s+(?:or|and)\\s+${ART}${KIND})+`, 'g');

function kindOf(w: string): string {
  if (/cash/.test(w)) return 'MFS_CASHOUT';
  if (/card/.test(w)) return 'CARD_TXN';
  if (/bill/.test(w)) return 'BILL_PAY';
  if (/log/.test(w)) return 'LOGIN';
  return 'TRANSFER';
}

const NUM = String.raw`(-?\d+)`;
const UNIT = String.raw`(?:\s+(?:taka|tk|bdt|minutes?|mins?|days?|times|hours?|percent|per cent|%|payments?|transfers?|logins?|cash-?outs?|attempts?|accounts?|devices?|agents?|customers?|senders?))?`;
const VALUE_ITEM = String.raw`(?:«q\d+»|the number -?\d+|the string «q\d+»|-?\d+|true|false|null|npsb|beftn|rtgs|internal|online|pos|point of sale|students?|salaried|business|elderly|expat[_ ]family|expat families|general|fraud|legit|18-25|26-35|36-45|46-59|60\+|«types:[a-z_+]+»|transfers?|mfs cash-?outs?|card payments?|bill payments?)`;

function protect(c: string, ctx: Ctx): string {
  let s = ' ' + c + ' ';
  // groups that are empty on purpose
  s = s.replace(/all of an empty (?:list|set|group) of conditions (?:are|is) (?:met|true),? which is always true/g, ' «true» ');
  s = s.replace(/(?:any|at least one)(?: one)? of an empty (?:list|set|group) of conditions (?:is|are) (?:met|true),? which is never true/g, ' «false» ');
  // event-type enumerations ("transfers, MFS cash-outs, card payments or bill payments")
  s = s.replace(KIND_LIST, (m) => {
    const kinds = [...new Set([...m.matchAll(new RegExp(KIND, 'g'))].map((x) => kindOf(x[0])))].sort();
    return ` «types:${kinds.join('+').toLowerCase()}» `;
  });
  s = s.replace(/\boutgoing payments?\b(?!\s*\(?\s*«types)/g, ' «types:bill_pay+card_txn+mfs_cashout+transfer» ');
  s = s.replace(/\(\s*(«types:[a-z_+]+»)\s*\)/g, ' $1 ');
  // parentheses and "including this one" asides belong to the clause they sit in: remove their commas
  s = s.replace(/\(([^()]*)\)/g, (_m, inner: string) => ' ' + inner.replace(/,/g, ' ').replace(/\b(?:and|or)\b/g, '&') + ' ');
  s = s.replace(/,\s*((?:not |without )?(?:including|counting|excluding)(?: the current| this)?(?: one| payment| transfer| event| cash-?out| card payment)?|this (?:one|payment|transfer|event) (?:included|excluded|counts|does not count|also counts)|both ends (?:of the window )?included)\s*(?:,(?!\s*(?:and|or)\b))?/g, ' $1 ');
  // missing / null
  s = s.replace(/\b(?:is|are|was)\s+(?:either\s+)?(?:missing or null|null or missing|missing|absent or null|empty or missing)\b/g, ' «missing» ');
  s = s.replace(/\b(?:missing or null|null or missing)\b/g, ' «missing» ');
  // lists ("is one of", "is none of", "contains any of these, ignoring case")
  s = s.replace(/\b(?:is |are |was )?(?:one|any) of an empty (?:list|set) of values,? which is never true/g, ' «in» «emptylist» ');
  s = s.replace(/\b(?:is |are |was )?none of an empty (?:list|set) of values,? which is always true/g, ' «notin» «emptylist» ');
  s = s.replace(/\bcontains? any of an empty (?:list|set) of (?:values|words|strings),? which is never true/g, ' «contains» «emptylist» ');
  s = s.replace(/\bcontains? (?:any|one) of (?:these|the following)(?: words| values| strings| texts)?,? (?:ignoring|regardless of|without regard to) (?:case|upper or lower case|capitali[sz]ation)\s*:?/g, ' «contains» ');
  s = s.replace(/\b(?:contains? any of (?:these|the following)\s*:?|contains? any of)\b/g, ' «contains» ');
  s = s.replace(/\b(?:is|are|was) none of(?: these| the following)?\s*:?/g, ' «notin» ');
  s = s.replace(/\b(?:is|are|was) not one of(?: these| the following)?\s*:?/g, ' «notin» ');
  s = s.replace(/\b(?:is|are|was) (?:one|any) of(?: these| the following)?\s*:?/g, ' «in» ');
  const listRe = new RegExp(`(«(?:in|notin|contains)»)\\s*((?:${VALUE_ITEM})(?:\\s*,\\s*(?:(?:or|and)\\s+)?(?:${VALUE_ITEM})|\\s+(?:or|and)\\s+(?:${VALUE_ITEM}))*)`, 'g');
  s = s.replace(listRe, (_m, op, items: string) => {
    const parts = items.split(/\s*,\s*(?:(?:or|and)\s+)?|\s+(?:or|and)\s+/).map((x) => x.trim()).filter(Boolean);
    ctx.lists.push(parts);
    return ` ${op} «list${ctx.lists.length - 1}» `;
  });
  // not-equal
  s = s.replace(/\b(?:is|was|are) (?:not equal to|something other than|anything other than|different from|other than)\b|\bdoes not equal\b|\bisn't equal to\b|\bnot equal to\b/g, ' «neq» ');
  // numeric comparisons
  s = s.replace(new RegExp(`\\b(?:no more than|not more than|at most|a maximum of)\\s+${NUM}`, 'g'), ' «lte $1» ');
  s = s.replace(new RegExp(`\\b(?:no less than|not less than|no fewer than|not fewer than|at least|a minimum of)\\s+${NUM}`, 'g'), ' «gte $1» ');
  s = s.replace(new RegExp(`${NUM}(${UNIT})(\\s+ago)?\\s+or\\s+(?:more|greater|higher|longer|above|over|bigger|larger|later|older)\\b`, 'g'), ' «gte $1»$2$3 ');
  s = s.replace(new RegExp(`${NUM}(${UNIT})(\\s+ago)?\\s+or\\s+(?:less|fewer|lower|shorter|below|under|smaller|earlier|sooner|younger)\\b`, 'g'), ' «lte $1»$2$3 ');
  s = s.replace(new RegExp(`\\b(?:more than|greater than|higher than|longer than|bigger than|larger than)\\s+${NUM}`, 'g'), ' «gt $1» ');
  s = s.replace(new RegExp(`\\b(?:less than|fewer than|lower than|shorter than|smaller than)\\s+${NUM}`, 'g'), ' «lt $1» ');
  return s.replace(/\s+/g, ' ').trim();
}

// ------------------------------------------------------------------------------------------ structure
type Sep = 'and' | 'or' | 'comma';
interface Stream { pieces: string[]; seps: Sep[]; i: number }

const NUMWORDS: Record<string, number> = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6 };

function split(c: string): Stream {
  const pieces: string[] = [];
  const seps: Sep[] = [];
  const re = /\s*;\s*(?:(and|or)\s+)?|\s*,\s*(?:(and|or)\s+)?|\s+(and|or)\s+/g;
  let last = 0;
  for (const m of c.matchAll(re)) {
    pieces.push(c.slice(last, m.index));
    const w = m[1] ?? m[2] ?? m[3];
    seps.push(w === 'and' ? 'and' : w === 'or' ? 'or' : 'comma');
    last = m.index! + m[0].length;
  }
  pieces.push(c.slice(last));
  // A comma can sit inside one clause ("payees they never paid, in the 90 minutes before this one, is at least 3").
  // Fragments that cannot stand alone as a condition are glued back onto the previous piece.
  const CONT = /^(?:in the|during the|over the|for the|across the|is\b|are\b|was\b|were\b|equals?\b|«(?:gte|lte|gt|lt|in|notin|contains|neq|missing|list)|including|not counting|excluding|counting|which\b|whose\b|before this|after this|from the same|of the same|on the same|with the same|to the same|by the same|made\b|sent\b|paid\b)/;
  for (let k = pieces.length - 1; k > 0; k--) {
    if (seps[k - 1] === 'comma' && CONT.test(pieces[k].trim())) {
      pieces[k - 1] = pieces[k - 1] + ' ' + pieces[k];
      pieces.splice(k, 1);
      seps.splice(k - 1, 1);
    }
  }
  return { pieces, seps, i: 0 };
}

const FILLER = /^(?:and |also |plus |additionally,? |in addition,? |on top of (?:both of |all of |either of )?(?:those|that|these|this|them|it)(?: two| three)?,? |as well as |besides(?: that)?,? |at the same time,? |together with that,? |furthermore,? |moreover,? )+/;

function parseTop(c: string, ctx: Ctx): Cond {
  const st = split(c);
  const items: Cond[] = [parseExpr(st, ctx)];
  const seps: Sep[] = [];
  while (st.i < st.pieces.length) {
    seps.push(st.seps[st.i - 1] ?? 'and');
    items.push(parseExpr(st, ctx));
  }
  const real = items.filter((x) => !isEmptyMarker(x));
  if (real.length === 1) return real[0];
  if (seps.length && seps.every((x) => x === 'or')) return { any: real };
  return { all: real };
}

const EMPTY_MARK = { fact: '__empty__', op: 'noop' } as Cond;
const isEmptyMarker = (c: Cond) => c === EMPTY_MARK;

function cur(st: Stream): string { return (st.pieces[st.i] ?? '').trim(); }

function parseExpr(st: Stream, ctx: Ctx): Cond {
  let t = cur(st).replace(FILLER, '').trim();
  t = cleanEdges(t);
  st.pieces[st.i] = t;
  if (t === '') { st.i++; return EMPTY_MARK; }
  let m: RegExpMatchArray | null;
  if ((m = t.match(/^(?:it is|it's|it isn't|it is not) not the case that\s+|^it is not true that\s+|^it isn't true that\s+|^it is not so that\s+/))) {
    st.pieces[st.i] = t.slice(m[0].length);
    return { not: parseExpr(st, ctx) };
  }
  if (t === '«true»') { st.i++; return { all: [] }; }
  if (t === '«false»') { st.i++; return { any: [] }; }
  if ((m = t.match(/^both (?:of these:? |that )?/))) {
    st.pieces[st.i] = t.slice(m[0].length);
    const a = parseExpr(st, ctx);
    const b = parseExpr(st, ctx);
    return { all: [a, b] };
  }
  if ((m = t.match(/^either (?:of these:? |that )?/))) {
    st.pieces[st.i] = t.slice(m[0].length);
    const a = parseExpr(st, ctx);
    const b = parseExpr(st, ctx);
    return { any: [a, b] };
  }
  const allIntro = t.match(/^(?:all (?:of )?(?:the following|these|(\w+) of (?:these|the following))(?: (\w+))?(?: conditions| things)?(?: (?:are|is) (?:true|met|the case))?|(?:the following )?(\w+) (?:things|conditions)(?: (?:all )?(?:come together|are (?:all )?true|hold|are met|happen together|at once|together))*|each of (?:these|the following)(?: (\w+))?(?: things| conditions)?)\s*:\s*/);
  const anyIntro = t.match(/^(?:any (?:one )?of (?:the following|these|(\w+) things|(\w+) of (?:these|the following))(?: (\w+))?(?: conditions| things)?(?: (?:is|are) (?:true|met|the case))?|at least one of (?:the following|these|(\w+) things)(?: (\w+))?(?: conditions| things)?(?: (?:is|are) (?:true|met|the case))?|one of (?:these|the following) (\w+) (?:things|conditions)(?: (?:is|are) (?:true|met))?)\s*:\s*/);
  const intro = allIntro ?? anyIntro;
  if (intro) {
    const isAll = !!allIntro;
    const nWord = (intro.slice(1).find((x) => x && NUMWORDS[x] !== undefined)) as string | undefined;
    const n = nWord ? NUMWORDS[nWord] : undefined;
    st.pieces[st.i] = t.slice(intro[0].length);
    const items: Cond[] = [];
    while (st.i < st.pieces.length) {
      const sepBefore = items.length > 0 ? st.seps[st.i - 1] : 'comma';
      const it = parseExpr(st, ctx);
      if (!isEmptyMarker(it)) items.push(it);
      if (n !== undefined && items.length >= n) break;
      if (n === undefined && items.length > 1 && sepBefore !== 'comma') break; // ", and C" closes the list
    }
    return isAll ? { all: items } : { any: items };
  }
  st.i++;
  return parseAtom(t, ctx);
}

// ------------------------------------------------------------------------------------------ atoms
interface OpVal { op: string; value?: unknown; raw?: string }

function quoteVal(tok: string, ctx: Ctx): string { return ctx.quotes[+tok.replace(/[^0-9]/g, '')]; }

function parseScalar(x: string, ctx: Ctx): { ok: boolean; v?: unknown } {
  x = x.trim();
  let m: RegExpMatchArray | null;
  if ((m = x.match(/^the string («q\d+»)/))) return { ok: true, v: quoteVal(m[1], ctx) };
  if ((m = x.match(/^the number (-?\d+)/))) return { ok: true, v: Number(m[1]) };
  if ((m = x.match(/^(«q\d+»)/))) return { ok: true, v: quoteVal(m[1], ctx) };
  if ((m = x.match(/^(-?\d+)\b/))) return { ok: true, v: Number(m[1]) };
  if (/^true\b/.test(x)) return { ok: true, v: true };
  if (/^false\b/.test(x)) return { ok: true, v: false };
  if (/^null\b/.test(x)) return { ok: true, v: null };
  return { ok: false };
}

/** Finds the operator and raw value in a clause. */
function findOp(t: string, ctx: Ctx): OpVal | null {
  let m: RegExpMatchArray | null;
  if (/«missing»/.test(t)) return { op: 'is_missing', value: null };
  if ((m = t.match(/«(in|notin|contains)»\s*«(list\d+|emptylist)»/))) {
    const op = m[1] === 'in' ? 'in' : m[1] === 'notin' ? 'not_in' : 'contains_any';
    const items = m[2] === 'emptylist' ? [] : ctx.lists[+m[2].slice(4)];
    return { op, value: items, raw: 'list' };
  }
  if ((m = t.match(/«(gte|lte|gt|lt) (-?\d+)»/))) return { op: m[1], value: Number(m[2]) };
  if ((m = t.match(/«neq»\s*(.*)$/))) {
    const sv = parseScalar(m[1], ctx);
    return { op: 'neq', value: sv.ok ? sv.v : undefined, raw: m[1].trim() };
  }
  // equality: "is X", "equals X", "is equal to X", "is exactly X", "was X"
  if ((m = t.match(/\b(?:is equal to|equals|equal to|is exactly|is set to|matches|is|are|was|were|=)\s+((?:the string |the number )?(?:«q\d+»|-?\d+\b|true\b|false\b|null\b))/))) {
    const sv = parseScalar(m[1], ctx);
    if (sv.ok) return { op: 'eq', value: sv.v };
  }
  // a bare quoted string anywhere ("made in "Dhaka"")
  if ((m = t.match(/(?:the string )?«q\d+»/))) {
    const sv = parseScalar(m[0], ctx);
    if (sv.ok) return { op: 'eq', value: sv.v };
  }
  return null;
}

function listValues(items: string[], ctx: Ctx, mapper?: (w: string) => unknown): unknown[] {
  return items.map((it) => {
    const sv = parseScalar(it, ctx);
    if (sv.ok && !(mapper && typeof sv.v === 'string' && /^«/.test(it) === false)) return sv.v;
    return mapper ? mapper(it) : it;
  });
}

const RAIL = (w: string) => (/npsb/.test(w) ? 'NPSB' : /beftn/.test(w) ? 'BEFTN' : /rtgs/.test(w) ? 'RTGS' : /internal/.test(w) ? 'INTERNAL' : w);
const SEGMENT = (w: string) => (/student/.test(w) ? 'STUDENT' : /salaried/.test(w) ? 'SALARIED' : /business/.test(w) ? 'BUSINESS'
  : /elderly/.test(w) ? 'ELDERLY' : /expat/.test(w) ? 'EXPAT_FAMILY' : /general/.test(w) ? 'GENERAL' : w);
const ENTRY = (w: string) => (/online/.test(w) ? 'ONLINE' : /pos|point of sale|in person/.test(w) ? 'POS' : w);
const TYPEWORD = (w: string) => (/cash/.test(w) ? 'MFS_CASHOUT' : /card/.test(w) ? 'CARD_TXN' : /bill/.test(w) ? 'BILL_PAY' : /transfer/.test(w) ? 'TRANSFER' : w);
const AGE = (w: string) => {
  const m = w.match(/(18|26|36|46)\s*(?:-|to|through|and)\s*(25|35|45|59)/);
  if (m) return `${m[1]}-${m[2]}`;
  if (/60\s*\+|60 or (?:more|older|over|above)|«gte 60»/.test(w)) return '60+';
  return w;
};

function leaf(fact: string, op: string, value?: unknown): Cond {
  return op === 'is_missing' ? { fact, op } : { fact, op, value };
}

function enumAtom(fact: string, t: string, ctx: Ctx, mapper: (w: string) => unknown, plain?: unknown): Cond {
  const ov = findOp(t, ctx);
  if (ov && ov.raw === 'list') return leaf(fact, ov.op, listValues(ov.value as string[], ctx, mapper));
  if (ov && ov.op === 'neq') {
    const v = ov.value !== undefined ? ov.value : mapper(ov.raw ?? '');
    return leaf(fact, 'neq', v);
  }
  if (ov && ov.op === 'is_missing') return leaf(fact, 'is_missing');
  if (ov && ov.op === 'eq') return leaf(fact, 'eq', ov.value);
  return leaf(fact, 'eq', plain);
}

function boolAtom(fact: string, t: string, ctx: Ctx, negated: boolean): Cond {
  const ov = findOp(t, ctx);
  if (ov && ov.op !== 'eq' && ov.op !== 'neq') return leaf(fact, ov.op, ov.value);
  if (ov && (ov.op === 'eq' || ov.op === 'neq') && ov.value !== undefined) return leaf(fact, ov.op, ov.value);
  return leaf(fact, 'eq', !negated);
}

function numAtom(fact: string, t: string, ctx: Ctx): Cond {
  const ov = findOp(t, ctx);
  if (ov) return leaf(fact, ov.op, ov.raw === 'list' ? listValues(ov.value as string[], ctx) : ov.value);
  return leaf('unknown:' + t, 'eq', null);
}

function parseAtom(t: string, ctx: Ctx): Cond {
  const fact = recognize(t, ctx);
  return fact;
}

// --------------------------------------------------------------------------------- fact recognition
function typesIn(t: string): string[] {
  const set = new Set<string>();
  for (const m of t.matchAll(/«types:([a-z_+]+)»/g)) for (const k of m[1].split('+')) set.add(k.toUpperCase());
  if (set.size) return [...set].sort();
  if (/\b(?:sim\b|sim card|sim swaps?|sim (?:was|got|has been) (?:swapped|replaced|changed))/.test(t)) set.add('SIM_SWAP');
  if (/password/.test(t)) set.add('PASSWORD_RESET');
  if (/device changes?|changed (?:their|the|his|her) device|moved (?:the|their)? ?account (?:from .* )?to a new device|switched (?:to a new )?devices?|device (?:was|has been) changed|new device/.test(t)) set.add('DEVICE_CHANGE');
  if (/log(?:ged)?[- ]?ins?\b|log in\b|logins?\b|sign(?:ed)?[- ]?ins?\b|login attempts?/.test(t)) set.add('LOGIN');
  if (/cash-?outs?|cashed out/.test(t)) set.add('MFS_CASHOUT');
  if (/card payments?|card transactions?|card (?:was|has been) used|card purchases?|charges? (?:on|to) (?:the|this) card|payments? (?:with|on|using) (?:the|this) card|times? (?:the|this) card|uses? of (?:the|this) card/.test(t)) set.add('CARD_TXN');
  if (/bill payments?|bills? paid|paid (?:a |any )?bills?|bill-payments?/.test(t)) set.add('BILL_PAY');
  if (/\btransfers?\b|transferred|sent money|money sent/.test(t)) set.add('TRANSFER');
  return [...set].sort();
}

function keyExplicit(t: string): boolean {
  return /\bsame (?:account|card|device|payee|recipient|customer|receiving account|payee account)\b/.test(t);
}

function keyIn(t: string): string | null {
  const u = t.replace(/(?:different|distinct|unique|separate) (?:sending |source )?(?:accounts?|devices?|customers?|agents?|people|senders?|payers?)/g, '');
  const same = u.match(/(?:same|this|that|the current) (account|card|device|payee|recipient|customer|receiving account|payee account|beneficiary)/);
  const map = (w: string) => (/payee|recipient|receiving|beneficiary/.test(w) ? 'payee' : w === 'customer' ? 'customer' : w);
  if (same) return map(same[1]);
  if (/\bto (?:the|this) payee|\bthe payee\b|payee account|\breceiv/.test(u)) return 'payee';
  if (/\bthe card\b|\bcard\b(?! payments?)/.test(u)) return 'card';
  if (/\bthe device\b|\bdevice\b/.test(u) && !/device changes?|new device/.test(u)) return 'device';
  if (/\bthe account\b|\baccount\b/.test(u)) return 'account';
  if (/customer|\bthey\b|\btheir\b|\bthem\b|\bhe\b|\bshe\b|\buser\b/.test(u)) return 'customer';
  return null;
}

function windowIn(t: string): number | null {
  const m = t.match(/\b(?:in|during|over|across|for) the (?:last |past |previous |preceding )?(\d+) minutes?\b/)
    ?? t.match(/\b(?:last|past|previous|preceding) (\d+) minutes?\b/)
    ?? t.match(/\b(\d+)[- ]minute (?:window|period|span)\b/)
    ?? t.match(/\b(\d+) minutes? (?:before|prior to|leading up to|preceding) (?:this|the current|it)\b/);
  return m ? Number(m[1]) : null;
}

const FILTER_TAG: Record<string, string> = {
  'f.dev_big_60m': 'big', 'f.small_card_10m': 'small', 'f.out_new_sum_90m': 'newpayee',
  'f.dev_fail_30m': 'failed', 'f.failed_25m': 'failed', 'f.failed_logins_20m': 'failed', 'f.failed_logins_30m': 'failed',
  'f.failed_logins_45m': 'failed', 'f.failed_logins_60m': 'failed', 'f.mins_since_fail': 'failed', 'f.mins_since_login': 'success',
};

function aggIn(t: string): FeatureSpec['agg'] {
  if (/\b(?:different|distinct|unique|separate)\b/.test(t)) return 'distinct';
  if (/\b(?:largest|biggest|highest|maximum|max|single largest|greatest|top)\b/.test(t)) return 'max';
  if (/\b(?:total|sum|combined|altogether|in all|added up|add up|adding up|aggregate|cumulative)\b/.test(t)) return 'sum';
  if (/\b(?:memo|note|method|way|new device|device (?:id|identifier)|which device)\b/.test(t) && /\b(?:latest|last|most recent|previous|newest)\b/.test(t) && !/\bago\b|minutes?/.test(t)) return 'latestField';
  if (/\bago\b|\bsince\b|have passed|has passed|had passed|elapsed/.test(t) && windowIn(t) === null) return 'minsSince';
  return 'count';
}

function featureAtom(t: string, ctx: Ctx): Cond | null {
  const types = typesIn(t);
  const win = windowIn(t);
  const agg = aggIn(t);
  if (types.length === 0) return null;
  if (agg !== 'minsSince' && agg !== 'latestField' && win === null) return null;
  // Comparators: separate an amount filter ("of 10000 Taka or more") from the main comparison.
  const cmps = [...t.matchAll(/«(gte|lte|gt|lt) (-?\d+)»/g)];
  let main: RegExpMatchArray | undefined = cmps[0];
  let filter: string | null = null;
  if (cmps.length > 1) {
    for (const c of cmps) {
      const before = t.slice(Math.max(0, c.index! - 28), c.index!);
      if (/(?:\bof|worth|for|each|amounting to|valued at|amounts? of|with an amount of|sized|apiece|that were|that are|which were)\s*$/.test(before)) {
        filter = c[1].startsWith('g') ? 'big' : 'small';
      } else main = c;
    }
  } else if (cmps.length === 1 && /(?:taka|tk)\b/.test(t.slice(cmps[0].index! + cmps[0][0].length, cmps[0].index! + cmps[0][0].length + 8))
    && /(?:\bof|worth|each)\s*$/.test(t.slice(Math.max(0, cmps[0].index! - 12), cmps[0].index!))) {
    filter = cmps[0][1].startsWith('g') ? 'big' : 'small';
    main = undefined;
  }
  let tag: string | null = filter;
  if (types.includes('LOGIN') && !types.includes('TRANSFER')) {
    if (/fail|unsuccessful|did not succeed|didn't succeed|wrong|incorrect|bad password|rejected/.test(t)) tag = 'failed';
    else if (/success|succeeded|successfully|logged in\b/.test(t) && agg === 'minsSince') tag = 'success';
  }
  if (types.includes('TRANSFER') && /never paid|new payees?|first time|not (?:paid|sent .*) before|never (?:sent|transferred)|hadn't paid|had never paid|first-time/.test(t)) tag = tag ?? 'newpayee';

  let key = keyIn(t);
  let candidates = FEATURE_SPECS.filter((s) => s.agg === agg);
  const sameTypes = (s: FeatureSpec) => [...s.types].sort().join() === types.join();
  candidates = candidates.filter(sameTypes);
  if (win !== null) candidates = candidates.filter((s) => s.windowMin === win);
  candidates = candidates.filter((s) => (FILTER_TAG[s.name] ?? null) === tag);
  if (candidates.length > 1 && key) {
    const byKey = candidates.filter((s) => s.key === key);
    if (byKey.length) candidates = byKey;
  }
  if (candidates.length > 1) {
    const inc = /includ(?:ing|es|ed) (?:this|the current)|this (?:one|payment|transfer|event|cash-?out) (?:also )?(?:counts|included|too|as well)|counting this|(?:as well as|together with|plus|along with) this (?:one|payment|transfer|event)|this one included|current (?:one|event|payment|transfer) (?:also )?(?:counts|included)/.test(t)
      && !/not (?:counting|including)|excluding|without counting|does not count|doesn't count|not included/.test(t);
    const byInc = candidates.filter((s) => !!s.inc === inc);
    if (byInc.length) candidates = byInc;
  }
  if (candidates.length === 1 && key && candidates[0].key !== key && keyExplicit(t)) {
    // The text explicitly names a different key ("the same device") than the only feature of this shape:
    // it describes something the table does not define. Customer and account are interchangeable
    // (each customer owns exactly one account), so that pair never counts as a mismatch.
    const pair = new Set([key, candidates[0].key]);
    if (!(pair.has('customer') && pair.has('account'))) return { fact: `undefined:${t}`, op: 'eq', value: null };
  }
  if (candidates.length === 0 && win !== null) {
    // Same shape exists, only with other windows: the table defines no such window (RL §1.6 item 5).
    const shape = FEATURE_SPECS.filter((s) => s.agg === agg && sameTypes(s) && (FILTER_TAG[s.name] ?? null) === tag);
    if (shape.length && !shape.some((s) => s.windowMin === win)) return { fact: `undefined:${t}`, op: 'eq', value: null };
  }
  if (candidates.length !== 1) return { fact: `unknown:${t}`, op: 'eq', value: null };
  const name = candidates[0].name;
  // operator
  if (candidates[0].agg === 'latestField') {
    const ov = findOp(t, ctx);
    if (!ov) return { fact: name, op: 'is_missing' };
    return leaf(name, ov.op, ov.raw === 'list' ? listValues(ov.value as string[], ctx) : ov.value);
  }
  if (main) return leaf(name, main[1], Number(main[2]));
  const ov = findOp(t.replace(/«(?:gte|lte|gt|lt) -?\d+»/g, ''), ctx);
  if (ov) return leaf(name, ov.op, ov.raw === 'list' ? listValues(ov.value as string[], ctx) : ov.value);
  return { fact: name, op: 'eq', value: null };
}

function recognize(t: string, ctx: Ctx): Cond {
  // --- built-in facts first (their phrases are specific)
  if (/beneficiar|saved (?:this|the) payee|added (?:this|the) payee/.test(t) && /minutes?|\bago\b|since/.test(t)) {
    return numAtom('counterparty.mins_since_beneficiary_add', t, ctx);
  }
  if (/confirmed|fraudster|known fraud|flagged as fraud|marked as fraud/.test(t) && /payee|recipient|counterparty|account|analyst/.test(t)) {
    return boolAtom('counterparty.confirmed_fraud', t, ctx, false);
  }
  if (/first (?:paid|sent|transferred|payment)|first seen|first-seen/.test(t) && /\bdays?\b/.test(t)) {
    return numAtom('counterparty.first_seen_days', t, ctx);
  }
  if (/first (?:paid|seen)|first-seen/.test(t) && /date/.test(t)) {
    const ov = findOp(t, ctx);
    return ov ? leaf('event.counterparty.first_seen', ov.op, ov.value) : leaf('event.counterparty.first_seen', 'is_missing');
  }
  if (/percent|per cent|%|percentage/.test(t) && /monthly|month|average/.test(t)) {
    return numAtom('txn.amount_pct_of_monthly_avg', t, ctx);
  }
  if (/never (?:paid|sent|transferred)|(?:has|have|had)n'?t (?:paid|sent)|not (?:paid|sent) (?:to )?(?:this|that|the) payee before|new payee|payee (?:is|was) new|first time (?:paying|sending)|whether the payee is new|payee they have never|never been paid|never paid before/.test(t)
    && !windowIn(t)) {
    return boolAtom('counterparty.is_new', t, ctx, false);
  }
  // The positive form: a payee already paid before is "not new".
  if (/(?:payee|recipient)\b.*\b(?:has|have|had|already)\s+(?:already\s+)?(?:paid|sent\s+(?:money\s+)?to)\s+(?:them\s+|it\s+)?before|paid (?:this|that|the) payee before|(?:known|existing|familiar) payee|payee (?:is|was) not new/.test(t)
    && !windowIn(t)) {
    return boolAtom('counterparty.is_new', t, ctx, true);
  }
  if (/\bbalance\b|could still spend|can still spend|available (?:funds|money|amount)|spendable|left to spend/.test(t)) {
    return numAtom('account.balance', t, ctx);
  }
  if (/\bhour\b|o'clock|time of day|clock/.test(t) && !windowIn(t)) {
    return numAtom('txn.hour', t, ctx);
  }
  const homeGeoField = /home (?:city|district|geo|location|area|town)|usual (?:city|district|location)/.test(t);
  if (homeGeoField && /«q\d+»|«(?:in|notin|neq|missing)/.test(t) && !/made|done|from|outside|away/.test(t)) {
    return enumAtom('event.customer.home_geo', t, ctx, (w) => w);
  }
  if (homeGeoField || /away from home|outside (?:of )?(?:their|the customer's|his|her) home|at home\b|from home\b/.test(t)) {
    const neg = /outside|away from|not (?:in|from|at|made in|made from)|other than|elsewhere|different (?:city|district|place) (?:than|from)/.test(t);
    return boolAtom('txn.geo_is_home', t, ctx, neg);
  }
  // --- history features
  const feat = featureAtom(t, ctx);
  if (feat) return feat;
  if (/password (?:was )?reset|reset (?:of|their|the) password|password-reset/.test(t) && /(?:latest|last|most recent)/.test(t)
    && /method|done (?:by|through|via|with|using)|(?:by|through|via|using) «q|«(?:in|notin|neq|contains|missing)/.test(t)) {
    return enumAtom('f.last_reset_method', t, ctx, (w) => w);
  }
  // --- event fields
  if (/\bsalary\b|employer|paid (?:the|their) salary/.test(t) && /«q\d+»|«(?:in|notin|neq|contains|missing)/.test(t)) return enumAtom('event.source', t, ctx, (w) => w);
  if (/remittance|from abroad|source country|country (?:it|the money) came from/.test(t) && /«q\d+»|«(?:in|notin|neq|contains|missing)/.test(t)) return enumAtom('event.source_country', t, ctx, (w) => w);
  if (/monthly|per month|a month/.test(t) && /average|usual|typical|normally/.test(t)) return numAtom('event.customer.avg_monthly_out', t, ctx);
  if (/account (?:was )?opened|account age|age of (?:the|their) account|account is .*days? old|opened .*days? ago|days since .*opened|account has existed|account has been open/.test(t)) return numAtom('event.customer.account_age_days', t, ctx);
  if (/last active|inactive|dormant|last activity|been active|last (?:used|seen)|since (?:they|the customer) (?:were|was) last/.test(t)) return numAtom('event.customer.last_active_days', t, ctx);
  if (/\baged?\b|age band|years old|age group|age bracket/.test(t)) {
    if (/«gte 60»|60\s*\+|60 or (?:more|older|over)|over 60/.test(t)) return leaf('event.customer.age_band', 'eq', '60+');
    return enumAtom('event.customer.age_band', t, ctx, AGE, AGE(t));
  }
  if (/segment|\belderly\b|\bstudents?\b|\bsalaried\b|business customers?|business segment|expat|general (?:customers?|segment)/.test(t)) {
    return enumAtom('event.customer.segment', t, ctx, SEGMENT, SEGMENT(t));
  }
  if (/\brail\b|\bnpsb\b|\bbeftn\b|\brtgs\b|internal transfer|internally|sent (?:by|via|over|through|on) /.test(t)) {
    return enumAtom('event.rail', t, ctx, RAIL, RAIL(t));
  }
  if (/memo|\bnote\b|message|reference|description|remark/.test(t)) return enumAtom('event.memo', t, ctx, (w) => w);
  if (/merchant/.test(t) && /categor|sells|kind|type/.test(t)) return enumAtom('event.merchant.category', t, ctx, (w) => w);
  if (/merchant/.test(t) && /country/.test(t)) return enumAtom('event.merchant.country', t, ctx, (w) => w);
  if (/merchant/.test(t)) return enumAtom('event.merchant.id', t, ctx, (w) => w);
  if (/entry mode|\bonline\b|point of sale|\bpos\b|in person|card[- ]present/.test(t)) return enumAtom('event.entry_mode', t, ctx, ENTRY, ENTRY(t));
  if (/biller|bill category|kind of bill|type of bill|bill type|what (?:kind|sort) of bill|\bbill (?:is|was) (?:for|an?)\b|\bbill for\b/.test(t)) return enumAtom('event.biller_category', t, ctx, (w) => w);
  if (/\bagent\b/.test(t)) return enumAtom('event.agent_id', t, ctx, (w) => w);
  if (/payee'?s? bank|bank of the payee|recipient'?s? bank|counterparty'?s? bank|\bbank\b/.test(t)) return enumAtom('event.counterparty.bank', t, ctx, (w) => w);
  if (/payee'?s? name|name of the payee|recipient'?s? name|payee is (?:called|named)|\bnamed\b/.test(t)) return enumAtom('event.counterparty.name', t, ctx, (w) => w);
  if (/payee'?s? account|payee account|recipient(?:'s)? account|receiving account|sent to (?:the )?account|to account/.test(t)) return enumAtom('event.counterparty.account_id', t, ctx, (w) => w);
  if (/\bcard\b/.test(t) && /«q\d+»|«(?:in|notin|neq)/.test(t)) return enumAtom('event.card_id', t, ctx, (w) => w);
  if (/\bdevice\b/.test(t) && /«q\d+»|«(?:in|notin|neq|missing)/.test(t)) return enumAtom('event.device_id', t, ctx, (w) => w);
  if (/customer(?:'s)? (?:id|identifier|number)/.test(t)) return enumAtom('event.customer.id', t, ctx, (w) => w);
  if (/(?:own )?account(?: id| number| identifier)?\b/.test(t) && /«q\d+»/.test(t) && /(?:from|source|their|own|customer's)/.test(t)) return enumAtom('event.account_id', t, ctx, (w) => w);
  if (/event type|kind of (?:event|payment)|type of (?:event|payment)|(?:it is|it's|this is|the event is|the payment is) an? (?:transfer|mfs cash-?out|cash-?out|card payment|bill payment)|«types:/.test(t)
    && !/amount|taka/.test(t)) {
    const ov = findOp(t, ctx);
    if (ov && ov.raw === 'list') return leaf('event.type', ov.op, listValues(ov.value as string[], ctx, (w) => {
      const m = w.match(/«types:([a-z_+]+)»/); return m ? m[1].toUpperCase() : TYPEWORD(w);
    }));
    const tm = t.match(/«types:([a-z_+]+)»/);
    if (tm && tm[1].includes('+')) return leaf('event.type', ov && ov.op === 'neq' ? 'not_in' : 'in', tm[1].toUpperCase().split('+'));
    const w = tm ? tm[1].toUpperCase() : TYPEWORD(t.match(/(?:mfs cash-?out|cash-?out|card payment|bill payment|transfer)/)?.[0] ?? '');
    return leaf('event.type', ov && ov.op === 'neq' ? 'neq' : 'eq', w);
  }
  if (/\bgeo\b|location|\bcity\b|district|\bplace\b|(?:made|done|initiated|sent|happened|took place|originated|came) (?:from|in)\b|\bfrom «q|\bin «q/.test(t)) {
    return enumAtom('event.geo', t, ctx, (w) => w);
  }
  if (/\bamount\b|\btaka\b|\btk\b|\bbdt\b|\bworth\b|for «(?:gte|lte|gt|lt)/.test(t)) return numAtom('event.amount', t, ctx);
  if (/«(?:gte|lte|gt|lt) -?\d+»/.test(t) && /^(?:it|this|the (?:payment|transfer|transaction|cash-?out|mfs cash-?out|card payment|bill payment|bill))\b/.test(t)) {
    // Only the subject suggests the amount: keep the guess, but let the fallback confirm it.
    ctx.issues?.push('guessed amount: ' + t.slice(0, 80));
    return numAtom('event.amount', t, ctx);
  }
  if (/\bsucce|login (?:worked|failed)/.test(t)) return boolAtom('event.success', t, ctx, /fail|not succe|unsucce/.test(t));
  return { fact: `unknown:${t}`, op: 'eq', value: null };
}

export { OUT4 };
