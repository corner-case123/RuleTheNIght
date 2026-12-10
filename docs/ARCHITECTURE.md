# Night Watch: Analysis, Architecture and Build Plan

Sources: *Night Watch Problem Statement* (PS §n), *Night Watch Rule Language* (RL §n), `Night_Watch_Night_0.json` (N0).

---

## 0. Summary

- **What we build:** one stateful HTTPS service with `GET /health` and `POST /decide`. It is a real-time bank fraud rule engine. It puts each night's events back in order, keeps an exact ledger, turns rules written in English into an executable rule tree, evaluates them against features computed from the night's history, and answers every event synchronously.
- **What "optimal" means here:** scoring is an **exact field-by-field match with a reference service**. The Taka score is `Saved_you / Saved_correct`, capped at 1, and **applying the official rules exactly scores 1**, even where the rules are wrong (N0 holds a legitimate customer and its reference Taka is −22,500). Any fraud logic of our own makes the score worse (RL §1.7 "Street tip"). So optimization effort goes into **exactness, latency (never time out) and availability (never be down)**, not into smarter fraud detection.
- **Stack:** Node.js 24 LTS + TypeScript on raw `node:http`, one process holding all state in memory with a write-ahead log, Claude (`claude-opus-5-5`) only to translate rule text into a rule tree, and everything else deterministic. It ships as a Docker image to a **single always-on instance** with HTTPS in Singapore.

---

## 1. What is being asked

| Item | Requirement | Ref |
|---|---|---|
| Endpoints | `GET /health` → `200 {"status":"ok"}`; `POST /decide` → one JSON response per event | PS §5 |
| Sessions | Each `session_id` is one isolated night. Several nights run at once, and nothing carries over between them | PS §2, §6 |
| Ordering | Events are numbered `seq 1..N`. They may arrive out of order, duplicated, late or never. We reorder them ourselves and never wait forever | PS §6 |
| Ledger | Balances, holds (reservations), freezes, analyst verdicts, hold capacity per Dhaka hour | PS §10 |
| Rules | Rulesets arrive in `SESSION_START.config.rules` and as complete replacements in `RULES_UPDATE`. Each rule is **English text** that we compile to `{when, then{decision,reason,freeze}, stop}` | RL §1 |
| Facts | ~35 history features (`f.*`), 8 built-ins, and any `event.*` path, all with strict missing and type semantics | RL §1.4–§1.6, §2 |
| Response | `decision, reason_codes, matched_rules, actions, balance_after, facts, explanation`, or an error `{error}` with status 400/409 | PS §8 |
| Limits | Each request answered in **< 8 s**. `/health` ready within 90 s. Up for the whole 48 h evaluation window. Bursts of about 30 concurrent requests | PS §6.2, §12 |
| Submit | Base URL, GitHub repo, explanation video (used only to break ties) | PS §13 |

---

## 2. How it is graded, and what follows from that

Each graded field of each response is one **check**: status/error code, `decision`, `reason_codes`, `matched_rules`, `actions`, `balance_after`, and **every value inside `facts`** (PS §11). `explanation` is not scored.

| Dimension | Marks | What it most likely checks | What we must get right |
|---|---|---|---|
| Facts & features | 18 | Values in `facts` | Exact feature semantics (windows, keys, include-current, missing vs 0) |
| Rule engine | 14 | decision / reasons / matched_rules | Rule translation, priority order, `stop`, combining several matches |
| Concurrency | 12 | Bursts of requests for the same account | Process strictly one at a time per night. No double spending |
| Out-of-order | 12 | Reordering, gap give-up, `STALE_SEQ` | The sequencer |
| Consequences (Taka) | 12 | Taka saved ratio | Exact rules. A held or declined fraud stops the crew's follow-up attacks |
| Ledger | 10 | `balance_after`, freezes | Holds, captures, releases, INTERNAL credits |
| Idempotency | 9 | Duplicates | Replay the stored response byte for byte. `PAYLOAD_MISMATCH` |
| Validation | 7 | 400 codes | Exact error code per problem |
| Isolation | 6 | Parallel nights | No shared mutable state between sessions |

(The PDF doesn't say which check goes to which dimension. The middle column is inferred.)

**Grading rules that drive the design:**

1. **"Graded against your own night"** (PS §11): one wrong answer doesn't cost again on later events. That is forgiving.
2. **A timeout is worse than a wrong answer.** A timed-out event "has no effect on your money" in the grader's model, but our server *did* apply it. From then on our ledger diverges from the grader's view of our night, and the mismatch spreads. **Answering within 8 s is the top priority.**
3. **`422 COMPILATION_FAILED` is never the expected answer** (PS §8.4, RL §1.8). We **always ACK** `SESSION_START` and `RULES_UPDATE`, and handle a failed compile internally (keep the previous ruleset, or use the default only). A 422 can only lose marks.
4. **Rules are graded by their effect** (PS §11). How we represent rules internally doesn't matter. Only the answers do.
5. **Duplicates must repeat our own first answer**, even if that answer was wrong and even if the rules changed since.

---

## 3. Architecture

```
                 ┌──────────────────────────── one Node.js process ───────────────────────────┐
HTTPS ──► Proxy ─┤ http/server.ts ──► validate/ ──► SessionRegistry ──► Sequencer(session)     │
 (TLS end)       │   body read,         envelope +     Map<sid,Session>   reorder · dedupe ·   │
                 │   JSON parse,        per-type                          gap timer · stale    │
                 │   error→status       schemas                                │               │
                 │                                                           ▼               │
                 │                                   Processor (dispatch on type, in seq order)│
                 │        ┌───────────────┬──────────────┬───────────────┬─────────────────┐  │
                 │   money-in/out      RULES_UPDATE   ANALYST_VERDICT    other non-money    │  │
                 │   Pipeline §10.2    activate        Ledger.resolve    (ACK + history)    │  │
                 │     │   ▲            compiled set    fraud-payee set                     │  │
                 │     ▼   │                ▲                                                │  │
                 │  Ledger  Features ◄── History (per night, seq order)                      │  │
                 │     │    Builtins                                                         │  │
                 │     ▼    Evaluator ◄── CompiledRuleset ◄── RuleCompiler (async, cached)  │  │
                 │  ResponseStore (seq → {status, body, payloadHash})        │ Claude API     │  │
                 │  WAL (append-only JSONL) ──► disk volume                   ▼ (only for text)│  │
                 └────────────────────────────────────────────────────────────────────────────┘
```

### Module layout (each module has one job, and pure logic is kept apart from I/O)

```
src/
  server.ts                 HTTP: routes, body limit, JSON parse, maps errors to status codes, keep-alive tuning
  config.ts                 env: PORT, model id, timeouts, WAL path
  domain/types.ts           Event, Customer, Ruleset, CompiledRule, Condition, Response types
  domain/time.ts            parse "YYYY-MM-DDTHH:MM:SS+06:00" → epoch s; Dhaka hour; Dhaka calendar day
  domain/canonical.ts       stable JSON stringify (sorted keys) for comparing payloads
  validate/schema.ts        small declarative schema DSL → MISSING_FIELD / INVALID_FIELD
  validate/events.ts        per-type field specs (PS §7.3–7.7)
  session/registry.ts       Map<session_id, Session>, idle eviction
  session/sequencer.ts      ordering state machine (§4.2)
  engine/processor.ts       dispatches by type, runs one event at a time
  engine/pipeline.ts        PS §10.2 steps 1–7
  engine/ledger.ts          balances, holds, freezes, hold capacity, verdicts
  engine/history.ts         processed events, in seq order (with optional per-key indexes)
  rules/keywords.ts         THE keyword table: one source of truth for the evaluator, facts and the LLM prompt
  rules/features.ts         declarative feature specs (§4.5) + one generic aggregator
  rules/builtins.ts         account.balance, txn.*, counterparty.*
  rules/operators.ts        eq/neq/gt/…/contains_any/is_missing, strictly typed
  rules/evaluator.ts        condition tree, priority/id ordering, stop, combining matches
  rules/compiler/
    outcome.ts              deterministic regex extraction of decision/reason/freeze/stop
    llm.ts                  Claude call with structured output (condition tree)
    prompt.ts               built from keywords.ts + RL §1.7 conventions + N0 examples
    verify.ts               checks the compiled rule against the text (§4.8)
    cache.ts                text-hash → compiled rule (memory + disk)
  persist/wal.ts            append-only log + replay on boot
  response/build.ts         response assembly, facts collection, explanation template
test/                       unit tests per module + replay of Night 0
tools/replay.ts             replays a night file against any URL (local or deployed), diffs each field
```

---

## 4. Component designs

### 4.1 HTTP and validation

- Raw `node:http`: read the body (1 MB cap) and `JSON.parse` it. A parse failure or a body that isn't a plain object returns `400 MALFORMED_JSON`.
- Validation order: envelope (`session_id`, `seq`, `type`, `ts`, `received_at`) → `UNKNOWN_TYPE` → `UNKNOWN_SESSION` (unless `SESSION_START`) → per-type fields → `UNKNOWN_ACCOUNT`. Each test event has exactly one problem (PS §8.4), so the order only needs to be sensible.
- `MISSING_FIELD` means the field is absent **or null**. Exceptions: `memo` may be absent or null, and `counterparty.first_seen` must be present but may be null.
- `INVALID_FIELD` covers wrong JSON types, `amount` that is not a positive integer, unknown enum values (`rail`, `entry_mode`, `verdict`, `segment`, `age_band`), a timestamp that doesn't match `^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+06:00$` **or** is not a real date, and `seq` that is not a positive integer.
- `UNKNOWN_ACCOUNT`: a money event whose `account_id` isn't in `config.accounts`, or an `INTERNAL` transfer whose `counterparty.account_id` isn't.
- **Invalid events change nothing**: they are never stored and never take their seq's turn.
- Fields not listed in the PS are ignored.
- Why hand-written validators instead of zod/ajv: we need **exact control over which error code comes out** (MISSING vs INVALID) and over the null semantics. A generic schema library would still need a mapping layer, so writing them directly is less code and has fewer surprises.

### 4.2 Sequencer (out-of-order, idempotency, gaps)

Per-session state: `next` (next seq to process), `done: Map<seq, StoredResponse>`, `pending: Map<seq, {event, hash, waiters[]}>`, `givenUp: Set<seq>`, `gapTimer`.

```
on valid event e (hash = canonical(e without received_at)):
  if done.has(e.seq):     return hash==done.hash ? done.response : 409 PAYLOAD_MISMATCH
  if pending.has(e.seq):  if hash differs → 409 PAYLOAD_MISMATCH, else join its waiters
  if e.seq < next:        return 409 STALE_SEQ           // we gave this seq up
  pending.set(e.seq, …); drain(); await its promise

drain():                    // runs to completion synchronously, except while awaiting a compile
  while pending.has(next): process(pending[next]) → done; resolve waiters; next++
  if pending non-empty and no gapTimer:
      gapTimer = setTimeout(gap_timeout_ms):
          mark every missing seq in [next, min(pending)) as givenUp; next = min(pending); drain()
```

Why each piece is built this way:
- **Strict seq-order processing per night** is the only way that gives the reference answer: features, balances and the live ruleset all depend on order. Rushes are serialized per session, so **double spending can't happen** (Concurrency, 12 marks). Nights don't share state (Isolation).
- **Gap timer starts when a gap is first seen** (a later event arrives while `next` is missing), and lasts `gap_timeout_ms` (1500). The PS gives a wide safe band. Out-of-order stagger is ≤ 100 ms, so we must wait longer than that. A late copy of a dropped event arrives ≥ 4 s after the slot was given up, so we must give up well before that. 1.5 s sits safely in between.
- **`received_at` is excluded from the duplicate hash.** It is network metadata ("has no order", "no rule and no pipeline step uses it"), and a re-delivery can carry a new value. Comparing it could turn a real duplicate into a false `PAYLOAD_MISMATCH`.
- **Watchdog:** if any waiting request has been open for more than 6 s (several gaps in a row), give up the blocking seqs immediately. That keeps us under the 8 s limit, which matters because a timeout corrupts the ledger (§2 point 2).
- A `SESSION_START` duplicate replays its ACK. `SESSION_END` is processed normally, and the session is kept for late duplicates until it is evicted after being idle (2 h).

### 4.3 Decision pipeline (PS §10.2, implemented step by step)

Money-in (`SALARY_CREDIT`, `REMITTANCE_IN`): credit the account (even a frozen one) → `APPROVE ["NONE"]`, no rules, no facts.

Money-out (`TRANSFER`, `MFS_CASHOUT`, `CARD_TXN`, `BILL_PAY`):
1. Frozen → `DECLINE ["ACCOUNT_FROZEN"]`.
2. `available < amount` → `DECLINE ["INSUFFICIENT_FUNDS"]`. Equal is fine.
3. Rule engine → decision, reasons, matched_rules, and facts (all facts read by enabled rules).
4. HOLD and the Dhaka-hour bucket is full (`holdsUsed[YYYY-MM-DDTHH] ≥ capacity`) → `APPROVE ["HOLD_CAPACITY_EXCEEDED"]`. matched_rules stays as it was.
5. Final DECLINE and **any** matched DECLINE rule has `freeze` → `actions=[FREEZE]`, freeze the account.
6. Apply: APPROVE debits (and an INTERNAL transfer credits the receiver immediately). HOLD reserves the amount, uses one unit of capacity and opens a hold. DECLINE does nothing. Then set `balance_after = available`.

Steps 1–2 return `matched_rules: []`, `actions: []`, `facts: {}`. Non-money events skip the pipeline and return a plain ACK, but **they still go into history** (features need them).

### 4.4 Ledger and verdicts (PS §10.3–10.5)

- `available[acct]` is the only balance number we need: approved debits, open reservations and credits are all already reflected in it.
- `holds: Map<seq, {acct, amount, internalTo?, open}>`.
- `ANALYST_VERDICT(ref_seq)`: if `holds[ref_seq]` is open, then **FRAUD** releases it (`available += amount`) and **LEGIT** captures it (no change to the source, and credits `internalTo` if set). In every other case there is no money effect.
- **FRAUD on a TRANSFER** we processed (whatever its decision) adds `counterparty.account_id` to `fraudPayees`. Doing it again changes nothing.
- Capacity is never returned within its hour (PS §10.3).

### 4.5 Features: one generic engine driven by a declarative table

The keyword table (RL §2) is regular. Every feature is *(aggregation, event types, key, filter, window, include-current, empty value)*. We encode all ~35 as **data**, and one engine computes them. That keeps each definition a few lines long, makes it easy to check line by line against the PDF, and lets one test suite cover them all.

```ts
{ name:'f.out_count_{10,15,20,25,30}m', agg:'count', types:OUT4, key:'account', windowMin:N, incCurrent:false, empty:0 }
{ name:'f.out_cnt_60m',      agg:'count',     types:OUT4,             key:'account',  windowMin:60,  incCurrent:false, empty:0 }
{ name:'f.out_sum_30m_inc',  agg:'sum',  field:'amount', types:OUT4,  key:'account',  windowMin:30,  incCurrent:true,  empty:0 }
{ name:'f.out_new_sum_90m',  agg:'sum',  field:'amount', types:['TRANSFER'], key:'account', filter:firstSeenNull, windowMin:90, incCurrent:false, empty:0 }
{ name:'f.card_max_120m',    agg:'max',  field:'amount', types:['CARD_TXN'], key:'card', windowMin:120, incCurrent:true,  empty:MISSING }
{ name:'f.agents_90m',       agg:'distinct', field:'agent_id', types:['MFS_CASHOUT'], key:'account', windowMin:90, incCurrent:true, empty:0 }
{ name:'f.payers_60m',       agg:'distinct', field:'account_id', types:['TRANSFER'], key:'payee', windowMin:60, incCurrent:false, empty:0 }
{ name:'f.senders_15m',      …same, windowMin:15, incCurrent:true }      // the near-duplicates differ only in window and include-current
{ name:'f.cust_amt_60m',     agg:'sum',  field:'amount', types:['TRANSFER','LOGIN'], key:'customer', windowMin:60, … } // logins have no amount → skipped
{ name:'f.dev_big_60m',      agg:'count', types:['TRANSFER','MFS_CASHOUT'], key:'device', filter:amount>=10000, … } // cash-outs have no device_id → never count
{ name:'f.mins_since_sim_swap', agg:'minsSince', types:['SIM_SWAP'], key:'customer' }               // missing if none
{ name:'f.mins_since_fail',  agg:'minsSince', types:['LOGIN'], key:'customer', filter:success===false }
{ name:'f.last_memo',        agg:'latestField', field:'memo', types:['TRANSFER'], key:'account' } // latest event; missing if *its* memo is absent
```

Semantics we encode exactly (RL §1.6):
- **History** = valid, non-duplicate, processed events of this night in seq order, whatever decision they got. Given-up and invalid events are not in it.
- **Window** = `ts ∈ [t − W·60, t]`, both ends included, using whole-second epoch time.
- **Key**: if the current event has no value at the key (for example `card_id` on a TRANSFER), the feature is **missing (null)**, not 0. A past event with no value at the key never counts.
- **Include-current** applies only if the current event qualifies (right type and filter).
- **Distinct** values are tagged by type (`"1"` ≠ `1`).
- **minsSince** = `floor((t − t_prev)/60)`.
- Features are computed **only for events that reach the rule engine**, and **only the ones enabled rules read**, lazily, so nothing is wasted.

Why a linear scan instead of precomputed indexes: a night has tens to low hundreds of events, so `O(features × history)` takes microseconds. Indexes would add code and bug risk with no measurable gain. If profiling shows a need, `history.ts` can add per-key lists without changing the API.

### 4.6 Built-in facts (RL §1.5)

| Fact | Exact rule |
|---|---|
| `account.balance` | `available` just **before** this event (money-out only) |
| `txn.hour` | Dhaka hour of `ts` (money-out only) |
| `txn.geo_is_home` | `geo === customer.home_geo`, only for money-out events that **carry** `geo` (TRANSFER, MFS_CASHOUT). Missing on CARD_TXN and BILL_PAY |
| `txn.amount_pct_of_monthly_avg` | `floor(amount*100 / max(1, avg_monthly_out))` |
| `counterparty.is_new` | `first_seen === null` (TRANSFER only) |
| `counterparty.first_seen_days` | Dhaka calendar date of `ts` minus `first_seen` in days. Missing if null |
| `counterparty.confirmed_fraud` | `fraudPayees.has(payee)` → `true`/`false` (TRANSFER only) |
| `counterparty.mins_since_beneficiary_add` | Minutes since this customer's latest `BENEFICIARY_ADD` with `beneficiary.account_id == counterparty.account_id`. Missing if never |

### 4.7 Evaluator and operators (RL §1.2–§1.4)

- Rule order: enabled rules only, sorted by `priority` ascending, ties broken by `id` in **code-point** order (`<` in JS compares UTF-16 code units, so we use an explicit code-point comparator).
- Each matching rule is appended to `matched_rules`. If it matches and has `stop`, evaluation ends.
- **Every leaf is exactly true or false.** For every operator except `is_missing`, the leaf is false when the fact is missing, null or of the wrong type. That includes `neq` and `not_in`. `not` then flips it, as intended.
- Strict types: booleans are not numbers, and `in`/`not_in` elements must match the fact's JSON type.
- `contains_any`: both sides go through `.normalize('NFC').toLowerCase()`. An empty list is false. An empty-string element matches any present string. A fact that isn't a string is false.
- Unknown fact names (for example a "risk score" the table doesn't define) **evaluate as missing**. We never invent a value.
- `facts` in the response = every `f.*` and built-in keyword that an **enabled** rule reads (even if evaluation stopped before reaching it), with `null` when missing. It excludes `event.*` and names that aren't in the table.

### 4.8 Rule compiler (English → rule tree)

This is the one place where an AI model is useful, and the one place where correctness can't be proven by construction. Design:

1. **Outcome: deterministic.** The desk always uses fixed words for outcomes (RL §1.7): `approve|hold|decline`, `"as an account takeover"`…`"with no fraud reason"`, `"freeze the account"`, `"don't check any further rules"` / `"keep checking the rest"`. Regular expressions extract these with near-certainty, and they serve as a **cross-check** on the model's output.
2. **Condition: Claude with structured output.** The prompt is **generated from `keywords.ts`**, the same table the engine uses, so prompt and engine can't drift apart. It also contains the RL §1.7 conventions (boundary words, "it is not the case that…", typed values, lists, enum plain words such as "aged 60 or more" → `age_band eq "60+"`) and the N0 rule → compiled-JSON pair as a worked example. The output is a JSON-schema-constrained condition tree, with the schema unrolled to RL's 5-level nesting limit. The model is told to write a phrase that has **no exact keyword** (for example "failed logins in the 50 minutes before") as the literal non-table name, which then evaluates as missing, as the RL requires.
3. **Verifier** (rejects the result and retries with the error as feedback):
   - every fact is a table keyword or explicitly unknown;
   - each operator's value type is legal;
   - every number in the text appears in the tree as a value or a feature window, and every value in the tree appears in the text;
   - every double-quoted string in the text appears exactly in the tree;
   - nesting depth ≤ 5;
   - the model's outcome equals the regex outcome.
4. **Self-consistency:** two compiles run in parallel and their canonical trees are compared. If they disagree, a third compile breaks the tie by majority. Compiles are rare (a few per night), so the extra cost is negligible, and wall-clock time is unchanged because the calls run in parallel.
5. **Cache** keyed by `sha256(text)`, in memory and on disk. Hidden nights very likely reuse rule texts, so most compiles come from cache in ~0 ms. The cache is pre-warmed with the N0 texts.
6. **Latency control:**
   - Every rule in a ruleset compiles **in parallel**.
   - The system prompt (keyword table) uses **prompt caching**, which lowers time to first token and cost.
   - Compilation **starts as soon as the request arrives**, even if the `RULES_UPDATE` is still waiting for its turn in the sequencer. Compiling is a pure function of the text.
   - `SESSION_START` is compiled **before** we ACK it, because the grader waits for that ACK before sending anything else.
   - `RULES_UPDATE` is ACKed straight away (the correct answer is always ACK). The next money event for that night waits on the compile promise, with a 6 s ceiling.
   - If compiling fails for good, the previous ruleset (or default only) stays in force. That has the same effect as a 422, but the ACK still scores.
7. **Model:** `claude-opus-5-5` (the current default) at effort `low`/`medium`, plus the server-side refusal fallback. Accuracy here feeds 32+ marks (facts and rule engine), and calls are rare. If measured p95 latency per rule is too high for the 8 s budget, the documented alternative is `claude-sonnet-5-5`, and that switch is a one-line config change.

**Why not a hand-written parser?** "The wording is free and changes from rule to rule" (RL §1.7): outcome first or last, one sentence or two, spoken lists. A grammar written in a few hours would be brittle on hidden wording, while a frontier model handling a closed vocabulary with strict verification is robust. **Why not an LLM for everything?** Everything else (ordering, ledger, features, operators) is precisely specified and must be deterministic, fast and reproducible.

### 4.9 Response assembly

- Money events always carry `balance_after` and an `explanation`. The explanation is a template such as `"HOLD by R-ATO-03 (ACCOUNT_TAKEOVER); facts: f.mins_since_sim_swap=15, …"`, which matches N0's style.
- Non-money events get exactly `{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]}`.
- The stored response is the exact object we sent, so duplicates replay it unchanged.

---

## 5. Spec gaps and the reading we chose

| # | Gap | Our reading | Confidence |
|---|---|---|---|
| 1 | **How several matching rules combine** (no rule matched with `stop`) | Decision = **most severe** of the matched rules (DECLINE > HOLD > APPROVE). `reason_codes` = matched rules' reasons in evaluation order, deduplicated, with `NONE` dropped unless it is the only one. No match → `[default.decision]`, `[default.reason]`. Implemented as a **switchable strategy** so it can be flipped quickly | Medium. Supported by "any matched DECLINE rule" (§10.2 step 6) and "Order matters" (§8.2) |
| 2 | Duplicate comparison | Canonical JSON with sorted keys, **excluding `received_at`** | High |
| 3 | When the gap timer starts | When a later seq arrives while `next` is missing | High (the 0.1 s to 4 s band is safe) |
| 4 | FRAUD verdict on a transfer we never processed | Payee unknown, so it isn't marked | High |
| 5 | Facts on step-2/3 declines | `{}` (allowed: "may omit facts or send {}") | High |
| 6 | Compile failure | Always ACK and keep the previous rules | High (422 is never expected) |
| 7 | Hold-capacity bucket | `YYYY-MM-DDTHH` of the event's Dhaka `ts` | High |

---

## 6. Tech stack decisions

| Decision | Choice | Why | Rejected, and why |
|---|---|---|---|
| Runtime | **Node.js 24 LTS** | A single-threaded event loop means each night's processing runs **to completion without being preempted**, so balances can't race and no locks are needed (the cause of most concurrency bugs). JSON is native. First-class Anthropic SDK. Fast startup | **Go/Rust:** faster CPU, but CPU isn't the bottleneck (we need about 30 concurrent requests, Node handles about 10k req/s), and shared state would need mutexes per session, adding bug risk inside a 4 h window. **Python:** slower and loosely typed for a 15-type schema |
| Language | **TypeScript (strict)** | 15 event types, a recursive condition tree and about 70 keywords. The type system catches field-name and shape bugs at compile time | Plain JS: those bugs would only show up at runtime |
| HTTP | **raw `node:http`** | Two routes. Full control over body parsing, status codes and keep-alive. No framework overhead or default behaviour (such as automatic 415/400 responses) that could produce the wrong error code | Fastify/Express: their defaults have to be overridden for exact error mapping |
| State | **In-process memory + JSONL write-ahead log** | Every access is ~100 ns with no network hop. Nights are short-lived and isolated. The WAL (each processed event and give-up, appended in order) lets a restart **replay deterministically** to the exact same state | **Redis/Postgres:** network latency, another component that can fail, and race windows. **Several instances:** state would split across them, which is wrong by design |
| Topology | **Exactly one instance, one process** | The state is per night and lives in memory. A load balancer spreading one night across instances would break ordering and the ledger | Autoscaling or cluster mode: incorrect for this workload |
| Rule translation | **Claude `claude-opus-5-5` + verifier + cache** | See §4.8 | Pure regex grammar (brittle), local model (lower accuracy, heavy on CPU and RAM in a small VM) |
| Dependencies | `@anthropic-ai/sdk` only | Smaller attack surface, fast cold start, no surprises from upgrades | Utility libraries we don't need |
| Tests | `node:test` (built in) | Zero dependencies, runs TypeScript directly on Node 24 | Jest/Vitest: extra install weight for no benefit here |
| Container | Multi-stage Docker, `node:24-slim`, non-root | The same artefact runs locally and in production. Small image, fast deploys | Platform buildpacks: less control |
| Hosting | **Fly.io, region `sin` (Singapore), 1 machine, auto-stop off, volume for the WAL** | Always on (no free-tier sleep), HTTPS built in, health checks with automatic restart, a persistent volume, and the closest major region to Bangladesh | **Render/Railway free tiers:** they sleep when idle, so mid-evaluation requests would time out. **Serverless:** no in-memory state. **A VPS with Caddy** is the equivalent fallback (§8) |

---

## 7. Performance and availability engineering

**Latency budget per request:** parse and validate < 0.1 ms. Features + evaluation < 1 ms. Waiting for the sequencer: 0 ms in order, ≤ 100 ms within an out-of-order wave, ≤ 1.5 s at a gap. Compiling: 0 ms on a cache hit, roughly 1–4 s cold (parallel). The worst case stays well inside 8 s, and the watchdog enforces a 6 s ceiling.

**Availability measures:**
- Every request handler is wrapped in try/catch, and the process never crashes on bad input. A last-resort catch-all still returns a schema-valid response.
- `server.keepAliveTimeout = 65 s` and `headersTimeout = 66 s` avoid sporadic 502s from the proxy reusing connections.
- **Fly proxy concurrency limits are raised** (`type="requests"`, soft 500, hard 1000). The defaults are low, and requests held open while we wait for a gap count against them.
- WAL + replay on boot. The compile cache is persisted. Health checks restart the process automatically.
- Idle sessions are evicted after 2 h, so memory stays flat over the 48 h window.
- An external uptime monitor pings `/health` every minute, so we find out about downtime during the evaluation window.

---

## 8. Deployment

**Primary: Fly.io**
```toml
# fly.toml
app = "night-watch-<team>"
primary_region = "sin"
[build]
[http_service]
  internal_port = 8080
  force_https = true
  auto_stop_machines = "off"
  auto_start_machines = true
  min_machines_running = 1
  [http_service.concurrency]
    type = "requests"
    soft_limit = 500
    hard_limit = 1000
  [[http_service.checks]]
    path = "/health"
    interval = "10s"
    timeout = "2s"
[mounts]
  source = "nw_data"
  destination = "/data"
[[vm]]
  size = "shared-cpu-1x"
  memory = "512mb"
```
Steps: `fly launch --no-deploy` → `fly volumes create nw_data -r sin -s 1` → `fly secrets set ANTHROPIC_API_KEY=…` → `fly deploy` → `fly scale count 1` → run `tools/replay.ts` against the HTTPS URL.

**Fallback: any VPS** (DigitalOcean, Lightsail or Hetzner, in Singapore): Docker plus **Caddy** for automatic Let's Encrypt HTTPS (with a domain, or `<ip>.sslip.io`), and `restart: always`.

**Deploy a skeleton in the first hour.** HTTPS, DNS and platform problems are the most likely things to sink a submission, and they have nothing to do with code quality.

---

## 9. Testing

1. **Unit tests:** each operator against its RL §1.4 cases (missing, null and type mismatch with `neq`/`not_in`/`not`). Each feature spec (window edges, include-current, missing key). Ledger (hold → FRAUD/LEGIT, INTERNAL credit, capacity per hour, freeze).
2. **Sequencer:** in order, a reversed wave, a duplicate while waiting, a duplicate after processing, mismatch, gap give-up, then a late copy → `STALE_SEQ`.
3. **Compiler golden tests:** N0's R-1 and R-2 texts must produce exactly the trees in RL §1.7. Plus our own paraphrases of the same rules (outcome first or last, list forms, `not`, typed values, unknown windows) to measure robustness.
4. **`tools/replay.ts`:** replays N0 (and synthetic nights we write) wave by wave against local or deployed URLs, sending the events of an out-of-order or rush wave concurrently, and diffs every graded field.
5. **Load:** 10 parallel synthetic nights with 30-request bursts. Assert p99 < 1 s (excluding gap waits) and no ledger drift.

---

## 10. Build order (ranked by marks at risk per hour of work)

| Phase | Content | Marks unlocked |
|---|---|---|
| 1 | Repo skeleton, `/health`, Docker, **deploy to HTTPS** | Removes the risk of not being reachable at all |
| 2 | Validation, sessions, sequencer, pipeline, ledger, verdicts (rules stubbed to default) | Concurrency, out-of-order, ledger, idempotency, validation, isolation ≈ 56 |
| 3 | Keyword table, operators, evaluator, features, built-ins, facts | Facts + rule engine ≈ 32 |
| 4 | Compiler (outcome regex → LLM → verifier → cache → voting) | Makes phase 3 real on hidden nights |
| 5 | Replay tool + N0 green + paraphrase tests | Confidence |
| 6 | WAL, watchdog, proxy tuning, uptime monitor, README + video | Availability, tie-break |

---

## 11. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| A rule is mistranslated | Rule and facts checks fail on every affected event | Verifier, self-consistency voting, golden and paraphrase tests |
| The multi-match combination reading is wrong (§5 #1) | Rule-engine checks on nights where several rules match | Switchable strategy. Check it once more against any example we find |
| Anthropic API outage during evaluation | Cold compiles fail | Persisted cache, SDK retries, server-side fallback model. A failed compile still ACKs and keeps the last rules |
| Process restart mid-night | Every later answer for that night is wrong | WAL replay, and no crash paths |
| Platform sleeps or scales | Timeouts or split state | Auto-stop off, exactly 1 machine, health checks |
| Numbers above 2^53 | Precision loss in `JSON.parse` | Taka amounts are far below that. Documented as an accepted risk |
