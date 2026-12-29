# Review — goose-rate-limiter

> Stage 5 artifact: the review passes applied to the change, the findings, and
> what was done about them.

- **Date:** 2026-12-28
- **Scope:** `limiter.js`, `server.js`, `config.json`, `test.js`, `start.sh`
- **Verdict:** ship — 0 open Important findings

## Passes

1. **Bugs** — logic errors, broken edge cases, subtle regressions.
2. **Security** — secrets, auth, injection, leakage.
3. **Compliance** — the diff matches [`spec.md`](spec.md) and [`plan.md`](plan.md).

Important = breaks behaviour, leaks data, or breaches a policy.
Nit = style / naming.

## Findings

| # | pass | severity | finding | disposition |
|---|---|---|---|---|
| 1 | bugs | Important | The queue never woke itself: once rpm was hit, the 3rd request sat until `max_queue_ms` and died with `QUEUE_TIMEOUT` (observed: 4 requests at rpm 2 took 5 s and failed). Only the server's 100 ms poll loop rescued it, and there was no loop in unit use. | **fixed** — `blockedFor()` returns time-to-window-roll; `schedulePump()` sets one self-wakeup timer; `release()` re-pumps; `cancelPump()` when the queue empties. Re-test: 4 calls at rpm 2 in 1009 ms. |
| 2 | bugs | Important | `stream: true` requests were never limited on tokens (no usage in a stream): usage was estimated from chars only. | **fixed** — `stream_options.include_usage = true` is forced; the SSE frames are scanned for `usage.total_tokens`; fallback `chars/4`. Test 12 proves +77. |
| 3 | bugs | Important | An upstream 429 held the concurrency slot during the retry sleep → the limiter could wedge itself. | **fixed** — `limiter.release(0)` before the sleep; `Retry-After` honoured, else 1 s → 15 s backoff, 2 retries. |
| 4 | bugs | Nit | `server.js` had a dead `let RES = null` and a no-op reference in the streaming closure. | **fixed** — removed; `node --check` clean. |
| 5 | bugs | Nit | The tpm unit test asserted a wait for 900/1000 tokens — but the limiter allows while under the limit. The test was wrong, not the code. | **fixed the test** — fill the window (1000) then expect the wait. |
| 6 | bugs | Nit | `tokens_last_minute` in the e2e was asserted as 200 but the 1 s test window prunes earlier tokens (correct behaviour). | **fixed the test** — assert lifetime `tokens_total == 200`. |
| 7 | security | Important | `OPENROUTER_API_KEY` must not enter the repo. | `.env` is in `.gitignore`, chmod 600, `.env.example` ships instead; `git check-ignore` confirms before the first commit. |
| 8 | security | — | Incoming `Authorization` is ignored: the limiter always sends its own upstream key. Good (Goose never sees it). `http-referer` / `x-title` are forwarded. | accepted |
| 9 | security | Nit | `/stats` and the proxy routes are open on `127.0.0.1` only; no size cap on the proxied body. | accepted for a localhost gateway; `RATE_LIMITER_KEY` exists if needed. Noted in testing.md gaps. |
| 10 | security | Nit | `RATE_LIMITER_KEY` comparison is a plain `!==` (timing not constant). | accepted — localhost-only, optional |
| 11 | compliance | — | R1–R15 of `spec.md`: port 4000 ✓, per-model buckets ✓, `*` default ✓, queue-then-429 ✓, alias rewrite ✓, URL+key at the limiter ✓, streaming ✓, usage counting ✓, 429 retry ✓, /health /stats /proxy ✓, zero deps ✓, optional key ✓, headers ✓. | all satisfied |
| 12 | compliance | — | `plan.md` files match the diff; deltas recorded (summary.md, GOAL_CHECK.md, test tolerances, planner 404) | recorded |
| 13 | compliance | Nit | `goose-planner` (`nvidia/nemotron-3-ultra-550b-a55b:free`) answers 404 from its provider. | **upstream**, not the limiter: the alias is rewritten and the call is counted (`served=1, tokens=22`). Left in the config; documented in the README. |

## Not fixed / carried forward

- No persistent counters (in-memory only) — acceptable, documented in `intent.md`.
- No CI workflow — `node test.js` is by hand.
- No test for the upstream-429 retry path.
- An allow-list of models (instead of pass-through for unknown names) is an
  open question from `intent.md`.

## What this review fed back

- The self-wakeup gap is the class of bug to look for again: "who wakes the
  queue?" is now the first question in any change to `limiter.js`.
- Test assumptions about timing windows (pruning) became explicit.
