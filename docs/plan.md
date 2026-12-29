# Plan — goose-rate-limiter

> Stage 3 artifact (plan mode): files that change, order of work, risks, the
> proof. Checked against the eventual diff in [`review.md`](review.md).
> Source: [`intent.md`](intent.md) · [`spec.md`](spec.md).

- **Date:** 2026-12-28
- **Status:** executed

## Files that change

| file | new? | what |
|---|---|---|
| `limiter.js` | new | `ModelLimiter` — rpm/tpm window, concurrency cap, FIFO queue, stats |
| `server.js` | new | OpenAI-compatible HTTP gateway in front of OpenRouter |
| `config.json` | new | listen, upstream, default, models, retry, queue |
| `test.js` | new | dependency-free runner: 4 unit tests + 1 end-to-end (mock upstream) |
| `start.sh` | new | background start/stop with a health wait |
| `.env` | new (gitignored) | `OPENROUTER_API_KEY` |
| `.env.example` | new | the template for `.env` |
| `README.md` | new | what it is, how it works, how to add a model |
| `LICENSE` | new | MIT |
| `docs/{intent,spec,plan,testing,review}.md` | new | the project docs |
| `../start_stack.sh` | edited | start the limiter on :4000 instead of LiteLLM (`GW_LITELLM=1` restores it) |
| `~/.config/goose/config.yaml` | edited | `LITELLM_HOST: http://localhost:4000/` (unchanged in effect) |

## Order of work

1. Read `../litellm/litellm_config.yaml` — model names, upstream ids, rpm 19 /
   tpm 500 000 / parallel 2, retry settings; read the `.env` key names.
2. `limiter.js` — the state machine, no I/O.
3. `config.json` — mirror the LiteLLM limits, port 4000 (drop-in).
4. `server.js` — `/v1/chat/completions` (queue → upstream → count), streaming
   SSE relay with forced `include_usage`, upstream-429 retry, proxy for
   everything else, `/health`, `/stats`.
5. `test.js` — prove the state machine (4 unit tests) and the HTTP path (mock
   upstream + spawned server).
6. Real call through the limiter to OpenRouter → confirm alias rewrite and
   token counting.
7. Switch the gateway: stop LiteLLM, `./start.sh` on :4000, `goose run` →
   `pong`, stats show served calls.
8. `start_stack.sh` — default to the limiter; `start.sh` helper.
9. README, GOAL_CHECK, summary; (this turn) git repo, LICENSE, docs.

## Risks and what was done about them

| risk | mitigation |
|---|---|
| Killing LiteLLM on :4000 breaks the session that is talking to it | validated the limiter on :4001 with a real `goose run` first, then switched |
| Tokens are under-counted (streams fine, streams lie) | force `stream_options.include_usage`; read the usage frame; fall back to `chars/4` |
| A queued request hangs forever | `max_queue_ms` 60 s + `max_queue` 200 → 429 |
| The queue never wakes after a window rolls | `blockedFor()` → self-wakeup timer; `release()` re-pumps; covered by the rpm test |
| Upstream 429 leaves the slot held | slot returned before the retry sleep |
| Key leaks into the repo | `.env` is gitignored; `.env.example` ships instead |
| Sandbox timers are ~10× slow | test thresholds widened (dt < 15 s); health wait loop instead of a fixed sleep |
| Port conflict with a running LiteLLM | `start.sh` health check first; `start_litellm.sh` refuses to start if something answers on the port |

## Proof

- `node test.js` → **12/12 passed** (rpm window, concurrency, tpm window, queue
  timeout, health, 4 concurrent calls at rpm 2, alias rewrite, queue header,
  stats, unknown model → `*`, SSE relay, stream usage +77).
- Real OpenRouter call through the limiter → `particle-ai/particle-1:free`,
  `x-ratelimit-queue-ms: 0`, 105 tokens counted.
- `goose run` through the limiter → `pong`; `/stats` `served` incremented.
- Live load (2026-12-28 21:15 UTC): `goose-worker served=45 · tokens=1,257,603 ·
  rejected=0`.

## Deltas from this plan (recorded, per the play)

- Added `summary.md` and `GOAL_CHECK.md` after the build (not in the first plan).
- Test tolerances widened for the slow sandbox timers.
- `goose-planner`'s upstream (`nvidia/nemotron-3-ultra-550b-a55b:free`) answers
  404 from its provider — an upstream availability issue; the limiter side is
  correct (alias rewritten, call counted).
