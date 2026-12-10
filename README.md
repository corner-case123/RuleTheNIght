# Night Watch — real-time bank rule engine

Submission for **RUET CSE Fest 2K27 · Byte City AI Hackathon · Mission 01 (Night Watch)**.

- **Base URL:** `https://night-watch-rtn-2k27.fly.dev`
- `GET /health` → `{"status":"ok"}` · `POST /decide` → one event in, one decision out

A single Node.js 24 process holds each night's state in memory and processes events strictly in `seq` order. It turns the spoken-English rules into exact rules with a deterministic compiler (no LLM, < 1 ms), applies the bank pipeline and ledger exactly, and logs every processed event to a write-ahead log so a restart rebuilds the same state.

| Check | Result |
|---|---|
| Public Night 0 | 7/7 responses, every graded field matches |
| Automated tests | 86/86 pass |
| HTTP stress (240 concurrent nights, 3,180 deliveries) | 0 mismatches |
| Restart from WAL + duplicate replay | identical answers |

## Documentation

- [docs/SYSTEM.md](docs/SYSTEM.md): full system documentation. Design and justification, the pipeline, features, compiler, performance, deployment, and how the gaps in the spec were read.
- [docs/TEST_CASES.md](docs/TEST_CASES.md): every test scenario, rule text and expected result. Machine-readable copies are in [test/fixtures/](test/fixtures/).

## Layout

```
src/        server.ts · validate.ts · session.ts · features.ts · evaluator.ts · compiler.ts · time.ts · wal.ts
test/       scenarios (S1–S11), compiler tests, fixtures/
tools/      replay.ts (diff a night against a URL) · stress.ts · compile.ts · export-tests.ts · gen-test-doc.ts
Dockerfile, fly.toml, .github/workflows/fly-deploy.yml
```

## Run locally

Requires Node.js ≥ 24. Nothing to build: Node runs the TypeScript directly. There are no runtime dependencies.

```bash
npm install                 # dev only: typescript + @types/node for type-checking
npm start                   # http://localhost:8080
# optional persistence:  WAL_PATH=data/wal.jsonl npm start
```

## Verify

```bash
npm test                                                        # 86 tests (scenarios, Night 0, compiler)
npm run typecheck
node tools/replay.ts Night_Watch_Night_0.json http://localhost:8080 --fresh-session
node tools/stress.ts http://localhost:8080 20                   # 20 copies of every night, concurrently
node tools/compile.ts "Hold it as an account takeover if ..."   # see what a rule text compiles to
```

## Deploy (Fly.io via GitHub Actions)

1. Fly.io dashboard → **Tokens** → create an organization token.
2. GitHub repo → Settings → Secrets and variables → Actions → add the token as `FLY_API_TOKEN`.
3. Push to `main`, or run the **test-and-deploy** workflow by hand.

The workflow runs the tests and creates the app and the volume `nw_data` if they are missing. It then deploys one always-on 256 MB machine in `sin`, checks `/health`, and replays Night 0 plus a stress batch against the live URL.

Environment variables: `PORT` (8080), `WAL_PATH` (`/data/wal.jsonl` in the container), `IDLE_EVICT_MS` (3 h), `REASON_MODE` (`all` | `winning`).
