# Testing — goose-rate-limiter

> Stage 4 (Test) artifact: how the change is proven, what the evidence was, and
> what is still uncovered.

- **Date:** 2026-12-29
- **Command:** `node test.js` → exit 0, **16/16 passed**
- **Dependencies:** none (Node stdlib only: `assert`, `http`, `child_process`)

## Strategy

Two layers, both in one file, no framework:

1. **Unit** — drive `ModelLimiter` directly (§4 of the spec): the rpm window,
   the concurrency cap, the tpm window, the queue timeout.
2. **End-to-end** — start a **mock upstream** (`http.createServer`, port 4999)
   and **spawn the real `server.js`** with a temporary `test_config.json`
   (port 4099, rpm 2 / 1000 ms), then call it over HTTP the way Goose would.

The limiter's state machine is deterministic; time is the only variable, so
assertions are "took at least ~1 window" plus generous upper bounds.

## The 16 checks

| # | test | asserts |
|---|---|---|
| 0 | `unitEnv` | `env.js` parses quotes / `export` / comments and puts `.env` into `process.env` without overriding a real env var (`envSource()` says `.env` vs `process.env`) |
| 0b | `unitKeyring` | 4 keys parsed; 3 keys used 3× each over 9 acquires (even spread); a 429 cools a key and it is skipped until expiry |
| 0c | `unitLogger` | `sk-or-…` and `authorization` are redacted before reaching `logs/limiter.log` |
| 1 | `unitRpm` | 4 `acquire()` at rpm 2 take ≥ 1 s (and < 15 s) — the 3rd waits for the window to roll |
| 2 | `unitConcurrency` | `max_parallel_requests: 1` → peak in-flight is exactly 1 |
| 3 | `unitTpm` | after 1 000 tokens in a 1 000-token window, the next acquire waits ≥ 0.8 s |
| 4 | `unitQueueTimeout` | with the only slot held, `acquire()` rejects `QUEUE_TIMEOUT` (→ HTTP 429) |
| 5 | e2e `/health` | `ok: true`, the model list is printed |
| 5b | e2e `/model/info` | LiteLLM shape: `model_name`, `litellm_params.model`, `model_info.max_input_tokens` 32000, `supports_vision` true, sha256 `id`; `?litellm_model_id=<id>` → 1 row; unknown id → 400 |
| 6 | e2e 4 concurrent calls | all HTTP 200 and total ≥ 900 ms at rpm 2 (queue, not fail) |
| 7 | e2e alias | the upstream request carried `mock/model`, not `test-model` |
| 8 | e2e header | `x-ratelimit-queue-ms` present (957 ms observed) |
| 9 | e2e `/stats` | `served == 4`, lifetime `tokens_total == 200` (4 × 50) |
| 10 | e2e unknown model | `some/other-model` goes to the `*` bucket and is passed through |
| 11 | e2e streaming | `stream: true` → SSE relayed, `data: [DONE]` seen |
| 12 | e2e stream usage | tokens counted from the SSE usage frame: +77 exactly |

## How it runs

```bash
cd goose-rate-limiter
node test.js
```

The e2e test writes `test_config.json` (gitignored), spawns
`node server.js` with `PORT=4099`, `OPENROUTER_BASE_URL=http://127.0.0.1:4999`,
`OPENROUTER_API_KEY=test-key`, polls `/health` until it answers (up to 30 s),
then kills the child and removes the config in `finally`.

**Sandbox note:** timers here run ~10× slow (a 1 s timeout fires at ~2 s), so
thresholds are loose (dt < 15 s) and the health wait is a loop, not a sleep.

## Evidence — 2026-12-28

```
unit:
  ok  env.js → .env lands in process.env, real env wins, quotes/comments parsed
  ok  rpm 2 → 4 requests in 1009 ms
  ok  max_parallel_requests 1 → never 2 in flight
  ok  tpm 1000 → waits 1008 ms once the window is full
  ok  queue timeout → QUEUE_TIMEOUT (→ HTTP 429)
e2e:
  ok  /health → ok, models ["test-model"]
  ok  4 concurrent calls → all 200 in 1070 ms (rpm 2 enforced)
  ok  model alias rewritten: test-model → mock/model
  ok  x-ratelimit-queue-ms header present: 970 ms
  ok  /stats → served 4, tokens 150, avg wait 485 ms
  ok  unknown model → default (*) bucket, passed through
  ok  stream=true → SSE relayed, [DONE] seen
  ok  stream usage counted from the SSE usage chunk: +77 tokens

16/16 passed
```

Live checks outside the suite:

| check | result |
|---|---|
| real OpenRouter call through the limiter | 200, `model: particle-ai/particle-1:free`, 105 tokens, `x-ratelimit-queue-ms: 0` |
| `goose run -t "Reply with the single word: pong"` via the limiter | answered `pong`; `/stats` `served` rose |
| `GET /v1/models` proxied | 460 models |
| `/stats` after the session | `goose-worker served=45 · tokens=1,257,603 · rejected=0` |

## Not covered (known gaps)

- No CI workflow — the suite is run by hand (`node test.js`).
- No test for the upstream-429 retry path (it needs a mock that answers 429).
- No test for `RATE_LIMITER_KEY` (optional incoming auth).
- No load/long-run test; the live numbers above are the only load evidence.
- `blockedFor` / `schedulePump` are covered only indirectly (by the rpm & tpm
  unit tests).

## Rules for changing the code

- Any change to `limiter.js` gets a unit test here first.
- Any change to a route gets an e2e assertion against the mock upstream.
- Keep the suite dependency-free: `node test.js` must stay runnable after
  `git clone` with nothing installed.
