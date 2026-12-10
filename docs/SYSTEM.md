# Night Watch: System Documentation

Real-time bank rule engine for the *Byte City AI Hackathon, Mission 01 (RUET CSE Fest 2K27)*.
Sources: *Night Watch Problem Statement* (PS §n), *Night Watch Rule Language* (RL §n), `Night_Watch_Night_0.json` (N0).

**Status of this build:** Night 0 passes (every field). 220/220 automated tests pass, including 127 extra rule paraphrases that the parser reads exactly on its own. 240 nights replayed concurrently over HTTP (3,180 deliveries) give 0 mismatches. Restart from the write-ahead log gives identical answers. A Gemini fallback (§10.3) translates any rule text the parser cannot fully read; every live answer it gave in testing matched the expected rule.

---

## Contents

1. [What the service does](#1-what-the-service-does)
2. [How it is scored, and what that means for the design](#2-how-it-is-scored-and-what-that-means-for-the-design)
3. [Technology choices and why](#3-technology-choices-and-why)
4. [Architecture and request flow](#4-architecture-and-request-flow)
5. [Validation](#5-validation)
6. [Sequencer: ordering, gaps, duplicates](#6-sequencer-ordering-gaps-duplicates)
7. [Decision pipeline and ledger](#7-decision-pipeline-and-ledger)
8. [Facts: features and built-ins](#8-facts-features-and-built-ins)
9. [Rule evaluation](#9-rule-evaluation)
10. [Rule compiler (English → rule)](#10-rule-compiler-english--rule)
11. [Persistence and crash recovery](#11-persistence-and-crash-recovery)
12. [Performance and availability](#12-performance-and-availability)
13. [Deployment and operations](#13-deployment-and-operations)
14. [Testing](#14-testing)
15. [How we read the gaps in the spec](#15-how-we-read-the-gaps-in-the-spec)
16. [Known limits and how to extend](#16-known-limits-and-how-to-extend)

---

## 1. What the service does

One HTTPS service with two endpoints (PS §5):

| Method | Path | Behaviour |
|---|---|---|
| GET | `/health` | `200 {"status":"ok"}` |
| GET | `/status/llm` | Operator view of the Gemini fallback: key states by number, counts (not used by the grader) |
| POST | `/decide` | One event in, one decision out, synchronously |

The grader streams many simulated banking **nights** (each with its own `session_id`) into `/decide`. For every event the service:

1. puts the event in its place in the night's order (events arrive late, twice, out of order or never);
2. keeps the night's bank state: balances, holds, freezes, verdicts and the history of everything processed;
3. turns the live ruleset, which arrives as **spoken English** and can be replaced mid-night, into exact rules;
4. evaluates those rules against facts computed from the night's history;
5. returns the one correct response.

Response shapes (PS §8):

```json
// money event
{"decision":"HOLD","reason_codes":["ACCOUNT_TAKEOVER"],"matched_rules":["R-ATO-03"],"actions":[],
 "balance_after":65000,"facts":{"f.mins_since_sim_swap":15,"counterparty.is_new":true,"f.out_count_10m":0,"f.failed_logins_45m":2},
 "explanation":"HOLD by R-ATO-03 (ACCOUNT_TAKEOVER); facts: ..."}
// every non-money event
{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]}
// invalid event
400 {"error":"MISSING_FIELD"}
```

---

## 2. How it is scored, and what that means for the design

Each graded field of each response is one check (status/error, decision, reason_codes, matched_rules, actions, balance_after, and every value in `facts`). The checks are grouped into 9 dimensions worth 100 marks: Facts 18, Rule engine 14, Concurrency 12, Out-of-order 12, Taka 12, Ledger 10, Idempotency 9, Validation 7, Isolation 6.

What this means for the design:

- **"Optimal" means exact.** The Taka score is `Saved_you / Saved_correct`, capped at 1, and *applying the official rules exactly scores 1* (PS §11.1), even where the rules hold an honest customer. N0's reference saving is −22,500 for that reason. Any fraud logic of our own lowers the score (RL §1.7 "Street tip"). So we invest in exactness, never timing out, and never going down.
- **A timeout is worse than a wrong answer.** A timed-out event "has no effect on your money" in the grader's model, but our server would have applied it. Our ledger would then diverge on every later answer. The design keeps every request well under the 8 s limit (§12).
- **Never return 422.** The expected answer to `SESSION_START` and `RULES_UPDATE` is always the ACK (RL §1.8). Our compiler never fails: anything it cannot map becomes a fact that reads as missing. So we always ACK.
- **Duplicates must repeat our own first answer**, byte for byte, even after the rules change (PS §6).
- **`explanation` is not scored.** It is a faithful template, not prose.

---

## 3. Technology choices and why

| Decision | Choice | Why | Rejected alternatives |
|---|---|---|---|
| Runtime | **Node.js 24 LTS** | A single-threaded event loop means one night's events are processed to completion with no interleaving, so balances cannot race and **no locks exist to get wrong** (Concurrency 12 marks, Isolation 6). JSON is native. Handles roughly 10k req/s per core against a need of about 30 concurrent requests | Go/Rust: faster CPU, but CPU is not the bottleneck, and they need per-session mutexes. Python: slower, weaker typing |
| Language | **TypeScript, strict, run directly** | 15 event types, a recursive condition tree and about 70 keywords: types catch shape bugs. Node 24 strips types natively, so there is **no build step** and the source that is tested is the code that runs | Plain JS (bugs only at runtime), a tsc/esbuild build (an extra artefact that can drift) |
| HTTP | Raw `node:http` | Two routes. Full control over status codes, body parsing and keep-alive. No framework defaults (such as automatic 415/400) that would produce the wrong error code | Express/Fastify |
| Dependencies | **None at runtime** | Nothing to break, fast cold start, a small image | — |
| State | **In-process memory + JSONL write-ahead log** | ~100 ns access. Nights are short-lived and isolated. The WAL lets a restart rebuild the exact state deterministically | Redis/Postgres: a network hop, another component that can fail, race windows |
| Topology | **Exactly one instance, one process** | Night state lives in memory. Spreading a night over instances would break ordering and the ledger | Autoscaling, cluster mode |
| Rule compiler | **Deterministic parser built on RL §1.7 conventions, with a Gemini fallback** | The desk's conventions (fixed outcome words, fixed boundary words, typed values, explicit grouping words, features named by meaning) make the language parseable. Parsing takes under 1 ms, never changes between runs and costs nothing. Only the free Gemini tier is available, and it is rate-limited, sometimes overloaded (503) and takes 1–6 s, so it is used **only** for texts the parser reports it could not fully read, with a strict time budget and validation (§10.3) | LLM as the primary compiler (slow, rate-limited, less exact), local model (too heavy for a 256 MB VM) |
| Hosting | **Fly.io, region `sin`, 1 always-on machine, 1 GB volume** | Always on (`auto_stop_machines = "off"`), built-in HTTPS, health checks with restart, a persistent volume for the WAL, and the closest major region to Bangladesh. A 256 MB machine for the ~3-day window costs well under the $1 credit | Free tiers that sleep (timeouts mid-evaluation), serverless (no memory state), Cloudflare Workers (no in-process state) |
| Deploy path | **GitHub Actions running flyctl** | Windows Application Control on the dev PC blocks `flyctl.exe`. The CI runner does test → deploy → smoke test on every push to `main` | Local flyctl (blocked by policy) |

---

## 4. Architecture and request flow

```
HTTPS (Fly proxy, TLS) ──► server.ts  ── JSON.parse ─► validate.ts ──► sessions Map ──► Session.submit (sequencer)
                                                                                         │ in seq order
                                                                                         ▼
                                                    Session.process ── money in ─► credit
                                                         │            ── money out ─► pipeline: frozen → funds → rules → capacity → freeze → apply
                                                         │            ── RULES_UPDATE ─► compileRuleset (compiler.ts)
                                                         │            ── ANALYST_VERDICT ─► release/capture, fraud payees
                                                         ▼
                                       history[] ──► features.ts (facts) ──► evaluator.ts (rules) ──► response + stored reply
                                                         │
                                                         └──► wal.ts (append line)
```

| File | Responsibility |
|---|---|
| [src/server.ts](../src/server.ts) | HTTP, body limit, JSON parse, error → status mapping, keep-alive tuning, idle eviction, WAL restore at boot |
| [src/validate.ts](../src/validate.ts) | Declarative per-type field specs → `MALFORMED_JSON` / `MISSING_FIELD` / `INVALID_FIELD` / `UNKNOWN_TYPE` |
| [src/session.ts](../src/session.ts) | One night: sequencer, decision pipeline, ledger, verdicts, `UNKNOWN_ACCOUNT` |
| [src/features.ts](../src/features.ts) | Keyword table as data (all features + built-ins) and the generic feature engine |
| [src/evaluator.ts](../src/evaluator.ts) | Operators, condition tree, rule ordering, stop, combining matches |
| [src/compiler.ts](../src/compiler.ts) | English rule text → compiled rule |
| [src/time.ts](../src/time.ts) | Timestamp parsing, Dhaka hour/day |
| [src/wal.ts](../src/wal.ts) | Write-ahead log and replay |
| [tools/replay.ts](../tools/replay.ts) | Replays a night file against a URL, diffs every graded field |
| [tools/stress.ts](../tools/stress.ts) | Concurrent multi-night HTTP stress test |
| [tools/compile.ts](../tools/compile.ts) | Prints compiled rules for texts or a night file (debugging) |

---

## 5. Validation

Order: body is a JSON object (else `MALFORMED_JSON`) → envelope (`session_id`, `seq` > 0 integer, `type`, `ts`, `received_at`) → `UNKNOWN_TYPE` → per-type fields → `UNKNOWN_SESSION` → `UNKNOWN_ACCOUNT`.

- Two passes per level: first "absent or null" (`MISSING_FIELD`), then "wrong type or impossible value" (`INVALID_FIELD`).
- Exceptions: `memo` may be absent or null. `counterparty.first_seen` must be **present** but may be null.
- `INVALID_FIELD` covers: amount that is not a positive integer (`10.5`, `0`, `-5`, `"100"`); unknown enums (rail, entry_mode, verdict, segment, age_band); timestamps that don't match `YYYY-MM-DDTHH:MM:SS+06:00` or aren't real dates (Feb 30); `received_at` earlier than `ts`.
- `UNKNOWN_ACCOUNT`: a money event's `account_id` not in `config.accounts`, or an `INTERNAL` transfer's `counterparty.account_id` not in it.
- **Invalid events change nothing and don't take their seq's turn**: they are rejected before the sequencer.
- Fields not in the PS are ignored. Rulesets are not validated beyond shape (RL §1.1: "You never need to validate a ruleset").

---

## 6. Sequencer: ordering, gaps, duplicates

State per night: `next` (next seq to process), `done` (seq → stored reply + payload hash), `pending` (arrived, waiting for earlier seqs), `givenUp`.

```
on valid event e:   hash = canonical JSON of e without received_at
  seq in done      → same hash: return stored reply; else 409 PAYLOAD_MISMATCH
  seq in pending   → same hash: wait for the same reply; else 409 PAYLOAD_MISMATCH
  seq < next       → 409 STALE_SEQ            (we gave this seq up)
  else             → pending; drain()

drain(): while pending has `next`: process it, store reply, answer every waiter, next++
         if something is still pending: gap timer = oldest pending arrival + gap_timeout_ms
gap timer fires:     every missing seq below the smallest pending seq is given up; drain()
```

- **Strictly one event at a time, in seq order, per night.** Everything in processing is synchronous, so no other request can interleave mid-event. Thirty simultaneous requests for one account can't double-spend.
- **Why the gap timer is 1.5 s from the blocked arrival:** out-of-order waves are staggered by at most 100 ms, and a late copy of a dropped event arrives at least 4 s after its slot was given up (PS §6.2). Waiting `gap_timeout_ms` (1500) is safely inside that band. Measuring from the oldest blocked arrival means consecutive gaps never add up past the 8 s limit.
- **`received_at` is not part of the duplicate identity.** It is network metadata ("no rule and no pipeline step uses it"), and a re-delivery may carry a new value. Internal cache fields (`__t`) are also excluded.
- Nights are evicted after 3 h idle, so memory stays flat over 48 h.

---

## 7. Decision pipeline and ledger

Money in (`SALARY_CREDIT`, `REMITTANCE_IN`): credit (even a frozen account) → `APPROVE ["NONE"]`, no rules.

Money out (`TRANSFER`, `MFS_CASHOUT`, `CARD_TXN`, `BILL_PAY`), PS §10.2:

| Step | Rule |
|---|---|
| 2 Frozen | `DECLINE ["ACCOUNT_FROZEN"]`, `matched_rules: []`, `facts: {}` |
| 3 Funds | available < amount → `DECLINE ["INSUFFICIENT_FUNDS"]` (equal is fine) |
| 4 Rules | Evaluate the live ruleset and collect facts (§8, §9) |
| 5 Capacity | HOLD and the Dhaka hour bucket (`YYYY-MM-DDTHH` of `ts`) already has `hold_capacity_per_hour` final holds → `APPROVE ["HOLD_CAPACITY_EXCEEDED"]`. `matched_rules` stays as it was |
| 6 Freeze | Final DECLINE and any matched DECLINE rule has freeze → `actions:[FREEZE]`, account frozen for the rest of the night |
| 7 Apply | APPROVE debits (INTERNAL also credits the receiver). HOLD reserves, uses one unit of capacity and opens a hold. DECLINE does nothing. `balance_after` = available |

Ledger state: `available` per account (debits, reservations and credits already applied), `holds` by seq, `holdsUsed` per hour, `frozen`, `fraudPayees`.

Analyst verdicts (PS §10.4): if the referenced seq has an open hold, FRAUD releases it (amount back to the sender) and LEGIT captures it (an INTERNAL transfer credits the receiver now). Otherwise there is no money effect. A FRAUD verdict on a processed TRANSFER adds its payee to `fraudPayees`, whatever we decided, and that drives `counterparty.confirmed_fraud`. Capacity is never returned within its hour.

---

## 8. Facts: features and built-ins

### 8.1 The feature table as data

Every feature in RL §2 is one line in [src/features.ts](../src/features.ts): *(aggregation, event types, key, field, filter, window, include-current, empty value)*. One generic function computes all of them, so each definition can be checked line by line against the PDF.

| Aggregation | Features |
|---|---|
| count | `f.bills_20m`, `f.card_30m`, `f.card_cnt_5m`, `f.card_count_10m`, `f.card_txn_15m`, `f.cash_count_60m`, `f.cashouts_10m`, `f.dev_big_60m` (amount ≥ 10000), `f.dev_fail_30m`, `f.failed_25m`, `f.failed_logins_{20,30,45,60}m`, `f.out_cnt_60m`, `f.out_count_{10,15,20,25,30}m`, `f.small_card_10m` (amount ≤ 100) |
| sum | `f.cust_amt_60m` (TRANSFER+LOGIN by customer; logins have no amount), `f.out_new_sum_90m` (first_seen null), `f.out_sum_{15,30,60,90}m`, `f.out_sum_30m_inc` (includes current) |
| max (missing if none) | `f.card_max_120m` (includes current), `f.card_max_30m`, `f.cash_max_45m`, `f.tr_max_60m` |
| distinct (type-tagged values) | `f.agents_90m` (inc), `f.cp_senders_30m` (inc), `f.dev_people_60m`, `f.devices_60m`, `f.payers_60m`, `f.senders_15m` (inc), `f.senders_to_cp_60m` (inc) |
| minutes since latest | `f.mins_since_device_change`, `_fail`, `_login`, `_out`, `_reset`, `_sim_swap` |
| latest value | `f.last_memo`, `f.last_out_memo`, `f.last_reset_method`, `f.new_device` |

Semantics that are easy to get wrong, each implemented exactly as RL §1.6 says:

- **History** = valid, non-duplicate, processed events of this night in seq order, whatever decision they got. Events given up as lost, invalid events and duplicates are not in it. Features read in a new `RULES_UPDATE` therefore see everything from before the update.
- **Window** `[t − W·60 s, t]`, both ends included.
- **Key missing on the current event → the feature is missing (`null`), not 0.** For example, a card feature on a TRANSFER. A past event without the key never counts. MFS cash-outs carry no `device_id`, so they never count toward `f.dev_big_60m`.
- **Include-current** only if the current event qualifies (type and filter).
- **Minutes since** = `floor(Δseconds / 60)`. **Latest value** is the value from the latest qualifying event; if that event lacks the field, the feature is missing.
- Features are computed lazily, only for events that reach the rule engine, and only those that enabled rules read.

### 8.2 Built-ins

| Fact | Implementation |
|---|---|
| `account.balance` | Available balance just before the event |
| `txn.hour` | Dhaka hour of `ts` |
| `txn.geo_is_home` | `geo === customer.home_geo`, only when the event carries `geo` (TRANSFER, MFS_CASHOUT). Otherwise missing |
| `txn.amount_pct_of_monthly_avg` | `floor(amount·100 / max(1, avg_monthly_out))` |
| `counterparty.is_new` | `first_seen === null` (TRANSFER only) |
| `counterparty.first_seen_days` | Dhaka calendar day of `ts` minus `first_seen` (missing if null) |
| `counterparty.confirmed_fraud` | `true`/`false` from `fraudPayees` (TRANSFER only) |
| `counterparty.mins_since_beneficiary_add` | Minutes since this customer's latest `BENEFICIARY_ADD` of this payee |

### 8.3 `facts` in the response

Every `f.*` and built-in keyword that an **enabled** rule of the live ruleset reads, even if evaluation stopped before reaching that rule, with `null` for missing values. `event.*` fields and names outside the keyword table are never echoed. Step-2/3 declines send `facts: {}`.

---

## 9. Rule evaluation

- Enabled rules sorted by `priority` ascending, ties broken by `id` in **code-point** order (an explicit comparator, because JS `<` compares UTF-16 code units).
- A matching rule is appended to `matched_rules`. A matching rule with `stop` ends evaluation.
- Operators (RL §1.4), strictly typed: for every operator except `is_missing`, a missing, null or wrongly typed fact gives **false**, including `neq` and `not_in`. `not` then flips it, as the RL intends. Booleans are not numbers. `in`/`not_in` elements must have the same JSON type. `contains_any` uses NFC normalization and lower-casing on both sides; an empty list is false and an empty-string element matches any present string.
- Unknown fact names read as missing.
- **Combining several matches** (not defined in the PDFs, see §15): decision = most severe (DECLINE > HOLD > APPROVE). `reason_codes` = matched rules' reasons in evaluation order, deduplicated, with `NONE` dropped unless it is the only one. `freeze` if any matched DECLINE rule freezes. No match → `[default.decision]`, `[default.reason]`. Setting env `REASON_MODE=winning` restricts reasons to rules whose decision equals the final one.

---

## 10. Rule compiler (English → rule)

[src/compiler.ts](../src/compiler.ts) turns each rule `text` into `{when, then:{decision,reason,freeze}, stop}`. It is deterministic and cached by text. Its design follows the conventions the desk promises to keep (RL §1.7).

### 10.1 Pipeline

1. **Normalize.** NFC, curly quotes to straight, whitespace. Every `"quoted string"` becomes a token `«qN»` so its contents (commas, Bangla, case) are never touched.
2. **Outcome**, from the fixed words: `approve | hold | decline` (the one followed by "it" wins); reason phrases "as an account takeover / mule activity / social engineering scam / card testing / dormant reactivation / with no fraud reason"; "freeze the account"; "don't check any further rules" → stop, "keep checking the rest" → continue.
3. **Condition text**: outcome phrases and connectors ("once that matches", "in that case", "then") are removed. The sentence with the most remaining content is the condition. Leading "if / when / look for" is dropped.
4. **Protection** (multi-word meanings become single tokens before any splitting):
   - type lists ("transfers, MFS cash-outs, card payments or bill payments", "outgoing payments") → `«types:…»`;
   - boundary words → `«gte N»` ("N or more", "at least N"), `«lte N»` ("N or less", "no more than N", "N minutes ago or less"), `«gt N»` ("more than N"), `«lt N»` ("less than N");
   - "is missing or null" → `«missing»`; "is not equal to / is something other than" → `«neq»`;
   - value lists after "is one of / is none of / contains any of these, ignoring case:" → `«in|notin|contains» «listN»`;
   - the empty forms ("one of an empty list of values, which is never true", "all of an empty list of conditions are met, which is always true");
   - commas inside parentheses and in asides such as ", including this one,".
5. **Structure** (recursive descent over clauses split at `,` / `;` / `and` / `or`): `it is not the case that X` → `not`; `both A and B` → `all`; `either A or B` → `any`; `all of these: …` / `three things come together: …` (N items) → `all`; `any one of these: …` → `any`; top-level run-ons ("A, and B, and on top of both of those either C or D") → `all`. Fragments that cannot stand alone (they start with "in the N minutes", "is …", a comparator) are glued back onto the previous clause.
6. **Leaf → keyword**, in this order:
   - **Built-ins** by their specific phrases: "added this payee as a beneficiary … minutes ago", "confirmed … fraudster", "first paid … days ago", "percent of … average monthly", "never paid before", "could still spend / balance", "hour … clock", "home city".
   - **Features by signature**: event types mentioned (`«types:…»`, logins, SIM swap, password reset, device change, cash-outs, card payments, bill payments, transfers), aggregation ("different" → distinct, "largest" → max, "total" → sum, "ago/since" → minutes-since, "latest memo/method/new device" → latest value, otherwise count), window "in the N minutes before", key ("same account/card/device/payee/customer"), filters (failed/successful logins, "of 10000 Taka or more", "of 100 Taka or less", payees never paid), and include-current ("including this one"). The signature must match **exactly one** feature of the table. **If none matches (for example a 50-minute window), the leaf becomes an `unknown:` fact that reads as missing**, exactly as RL §1.6 item 5 requires. We never pick the nearest feature.
   - **Event fields**: amount, segment (plain words such as "elderly" → `ELDERLY`), age band ("aged 60 or more" → `"60+"`), account age, last active, average monthly, rail ("sent by RTGS"), memo, merchant category/country/id, entry mode ("online", "point of sale"), biller category, agent, payee bank/name/account, card/device ids, event type ("it is an MFS cash-out"), geo ("made in "Dhaka"").
7. **Values**: `«qN»` → string, "the number N" → number, "the string "7000"" → string, `true/false/null`, integers (negative allowed), enum plain words → the enum value. Booleans said as a statement ("it's a transfer to a payee they have never paid before") → `eq true`, and the negated form ("outside the home city") → `eq false`.

8. **Self-check.** The parser records an *issue* whenever it is unsure: a clause it could not map (`unknown:`), a number read as the amount only because of the subject ("it is 500 or more"), no decision word, no reason, no stop/continue words, or an empty condition the text did not announce. A clause that is clearly *not in the table* (for example failed logins over 50 minutes, where the table only has 20/25/30/45/60, or card payments counted per account) is not an issue: it becomes an `undefined:` fact that reads as missing, as RL §1.6 item 5 requires.

### 10.2 Verified output

The three N0 rules compile to exactly the trees printed in RL §1.7. 201 more texts are tested, all listed in [docs/TEST_CASES.md](TEST_CASES.md):
- 74 in the first corpus, one or more for every feature in the table, plus many structures and outcome orders;
- 127 in a second corpus written afterwards: every keyword in new wording, outcome-first and two-sentence forms, typed values ("the number 1", "the string "7000""), negations, booleans, event types, deep nesting, quotes that contain "and", "either" and commas, Bangla, and wording taken from the keyword table's Meaning column ("the customer's SIM card was replaced", "what the merchant sells").

The parser alone reads all 127 exactly and confidently. Use `node tools/compile.ts "<text>"` to inspect any text.

### 10.3 Gemini fallback ([src/llm.ts](../src/llm.ts))

| Aspect | Behaviour |
|---|---|
| When | Only for an enabled rule whose text has a parser issue (§10.1 step 8), and only once per distinct text: answers are cached in memory and on disk |
| Keys | `GEMINI_API_KEYS` (comma-separated), from the environment only; never logged, never in the repo or image. Keys are used **serially**: the current key is used until it fails or is rate-limited, then the next one; the next call starts from the key that last worked |
| Models | `gemini-3.5-flash`, then `gemini-3.5-flash-lite` on the same key (`GEMINI_MODELS` to change), temperature 0, JSON output, minimal thinking |
| Failures | 403/401 (key revoked or project suspended): key disabled for 10 min. 429: that key+model rests for the server's `retryDelay`. 503 "high demand": 2 s rest. Timeout: next attempt immediately. 404 model: model dropped |
| Time | One attempt at most 3.5 s, all attempts together at most 6 s. During that time the night's later events wait in seq order (other nights are unaffected), so they still answer within the 8 s limit. The `RULES_UPDATE` itself is acknowledged at once |
| Trust | The answer is accepted only if every fact is a keyword of the table (or `unknown`), every feature window and every number appears in the text, every string is quoted in the text or is a published enum value, and the shape, operators, decision and reason are valid. The parser keeps the outcome parts it read with certainty (they use fixed words); the model supplies the condition |
| If it fails | The parser's own result is used, exactly as without the fallback. Nothing gets worse |
| Restarts | Validated answers are appended to `llm-cache.jsonl` next to the WAL and loaded before the WAL is replayed, so a restart rebuilds the same rules without calling Gemini |
| Visibility | `GET /status/llm` shows each key by number (ready / cooling-down / disabled, last error), calls, successes and rejections; the keys themselves are never shown. Problems are also logged as `[llm] …` |

Measured live: the model's answer matched the expected rule every time it answered (19/19), in 1.3–6 s. The free tier also returned 503 "high demand", rate limits and slow replies, which is why it is a fallback with a hard budget, not the primary compiler.

---

## 11. Persistence and crash recovery

- [src/wal.ts](../src/wal.ts) appends one JSON line per processed seq (`{sid, seq, ev}`), and one per given-up seq (`ev: null`), in processing order, to `/data/wal.jsonl` on the Fly volume.
- At boot every line is replayed through the same code. Rebuilding a night is deterministic, so balances, holds, freezes, stored replies and duplicate hashes all come back identical.
- Tested by killing the process mid-run, restarting, and replaying every Night 0 seq as a duplicate: 0 mismatches.
- If the volume is not writable, the WAL disables itself and the service keeps running in memory.

---

## 12. Performance and availability

| Concern | Measure |
|---|---|
| Latency | Parse + validate + features + rules: well under 1 ms per event. Compiling a ruleset: under 1 ms. The only waits are deliberate (out-of-order ≤ 100 ms, gap 1.5 s) and, only for a text the parser could not read, the Gemini fallback (at most 6 s, once per distinct text) |
| Measured | 240 concurrent nights (3,180 deliveries) on one process: p50 89 ms, p99 546 ms (client-side, including the stress client's own queueing), max 1.9 s (a deliberate gap wait) |
| 8 s limit | The gap wait is measured from the oldest blocked arrival, so it can't stack. Nothing else blocks |
| Crashes | Every request is wrapped in try/catch, with a schema-valid fallback. `uncaughtException` and `unhandledRejection` are logged and the process keeps running. WAL restore covers restarts |
| Proxy | `keepAliveTimeout` 65 s and `headersTimeout` 66 s (longer than the proxy's idle timeout, so no 502s from reused sockets). Fly concurrency limits raised to soft 500 / hard 1000 *requests*, because held-back requests count against them |
| Memory | Idle nights evicted after 3 h. `--max-old-space-size=200` fits the 256 MB VM |
| Uptime | One always-on machine, Fly health check on `/health` every 15 s with automatic restart |

---

## 13. Deployment and operations

**Pipeline** ([.github/workflows/fly-deploy.yml](../.github/workflows/fly-deploy.yml)), on every push to `main`:
1. `test` job: Node 24, `node --test test/*.test.ts` (86 tests).
2. `deploy` job: create the app `night-watch-rtn-2k27` and volume `nw_data` (sin, 1 GB) if missing → `flyctl deploy --remote-only --ha=false` → `flyctl scale count 1` → curl `/health` → replay Night 0 and a stress batch **against the live URL**.

**One-time setup:** Fly dashboard → Tokens → create an organization token → GitHub repo → Settings → Secrets and variables → Actions → `FLY_API_TOKEN`.

**Service URL:** `https://night-watch-rtn-2k27.fly.dev`, the base URL to submit.

**Runbook:**

| Task | How |
|---|---|
| Run locally | `node src/server.ts` (PORT 8080; `WAL_PATH=data/wal.jsonl` to persist) |
| Test everything | `npm test` |
| Check the Gemini keys live | `node --env-file=.env tools/check-llm.ts 8` (key states by number, agreement with expected rules), or `GET /status/llm` on the service |
| Check the live service | `node tools/replay.ts Night_Watch_Night_0.json https://night-watch-rtn-2k27.fly.dev --fresh-session` |
| Load test | `node tools/stress.ts https://night-watch-rtn-2k27.fly.dev 10` |
| Redeploy | push to `main`, or Actions → test-and-deploy → Run workflow |
| Configuration | `PORT`, `WAL_PATH`, `IDLE_EVICT_MS`, `REASON_MODE` (`all` default / `winning`), `GEMINI_API_KEYS`, `GEMINI_MODELS`, `GEMINI_THINKING` (`off` to disable), `LLM_BUDGET_MS` (6000), `LLM_CACHE_PATH` |
| Gemini keys on Fly | GitHub repo secret `GEMINI_API_KEYS` (comma-separated); the workflow stores it as a Fly secret before each deploy. Locally: `.env` (git-ignored) and `node --env-file=.env src/server.ts` |

---

## 14. Testing

See [docs/TEST_CASES.md](TEST_CASES.md) for every case and every rule used. In summary:

| Suite | Count | Result |
|---|---|---|
| Night 0 (public), plus a full duplicate replay | 7 deliveries ×2 | 0 mismatches |
| Scenario nights (validation, ledger, freeze, capacity, internal, ordering, rush, features, built-ins, logic, isolation) | 11 nights, 152 deliveries | pass |
| Compiler paraphrases + feature phrases + structures | 74 | pass |
| Paraphrase corpus 2 (parser alone must be exact and confident) | 127 | pass |
| Gemini fallback, offline with a mock (validation, serial rotation, waiting night, no keys, watchdog, outcome-only merge) | 7 | pass |
| Gemini fallback, live (`tools/check-llm.ts` + a live night through the server) | 19 answers | 19/19 matched; night decided correctly after a 2.7 s wait |
| HTTP stress (20 copies of every night, concurrent) | 240 nights, 3,180 deliveries | 0 mismatches |
| Crash/restart from WAL | Night 0 duplicates | 0 mismatches |

---

## 15. How we read the gaps in the spec

| Gap | Reading | Why |
|---|---|---|
| How several matching rules combine | Most severe decision; reasons of all matched rules in order, deduplicated, `NONE` dropped unless alone | "Any matched DECLINE rule has freeze" (PS §10.2) implies several matches feed one decision. "Order matters" (PS §8.2) implies several reasons. Switchable with `REASON_MODE` |
| Duplicate identity | Canonical JSON without `received_at` | `received_at` is network metadata that can change on re-delivery |
| When the gap timer starts | Oldest blocked arrival + `gap_timeout_ms` | Safe inside the 0.1 s to 4 s band in PS §6.2 |
| FRAUD verdict on a transfer we never processed | Payee not marked | We don't know its payee |
| Compile failure | Always ACK, keep the previous ruleset | 422 is never the expected answer |
| Hold-capacity hour | `YYYY-MM-DDTHH` of the event's Dhaka `ts` | PS §10.3 "by the Dhaka clock, in which the held events happened" |

---

## 16. Known limits and how to extend

- **The compiler is rule-based.** Wording far outside the RL §1.7 conventions can mis-map a clause. Mitigations: the parser reports what it is unsure of and asks the Gemini fallback (§10.3); an unmapped clause otherwise becomes a missing fact (it never invents values); and 204 wording tests (the 3 Night 0 rules plus 201 paraphrases) cover every keyword and structure.
- **The Gemini free tier is unreliable** (suspended project on key #1, 503 high demand, rate limits, 1–6 s replies). The fallback has a hard 6 s budget; when it gets no trustworthy answer, the parser result is used.
- **Replay edge case:** if the fallback failed for a text in one night and succeeded for the same text in a later night, a restart replays the first night with the later answer. This needs a fallback failure, a later success for the identical text and a restart, so it is very unlikely. To support a new phrasing, add the phrase to the relevant regex in `recognize()` / `typesIn()` / `aggIn()` and add a test case in `test/compiler*.test.ts`.
- **A new feature keyword** is one line in `FEATURE_SPECS` (plus a filter tag in `FILTER_TAG` if it filters).
- **Numbers above 2^53** would lose precision in `JSON.parse`. Taka amounts are far below that.
- **Single instance by design.** Scaling out would split night state. Vertical headroom is large: one core handles roughly 100× the stated load.
