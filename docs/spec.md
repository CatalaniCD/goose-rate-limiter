# Spec — goose-rate-limiter

> Stage 2 (Design) artifact. Requirements and design for the intent in
> [`intent.md`](intent.md).

- **Date:** 2026-12-28
- **Status:** implemented (see [`plan.md`](plan.md), [`testing.md`](testing.md))

## 1. Scope

In scope: an OpenAI-compatible HTTP gateway in front of OpenRouter that limits
per-model rpm / tpm / concurrency for Goose.

Out of scope: multi-tenant auth, persistent counters, cost accounting,
request caching, a UI.

## 2. Requirements

| id | requirement | why |
|---|---|---|
| R1 | The server listens on `127.0.0.1:4000` by default (configurable). | drop-in for the LiteLLM proxy; Goose config unchanged |
| R2 | Limits are **per model name** as Goose sends it (`goose-worker`, `goose-planner`). | each model has its own quota on OpenRouter |
| R3 | `rpm`, `tpm`, `max_parallel_requests` per model, from `config.yaml`. | mirrors `litellm_config.yaml` |
| R4 | Unknown model name → the `*` default bucket (never unlimited). | fail safe, supports "many models" |
| R5 | A request over a limit **waits** in a FIFO queue (max 60 s, max 200 deep) rather than failing. | an agent should be slowed, not broken |
| R6 | Queue timeout/overflow → HTTP 429 with `Retry-After`. | the only hard failure |
| R7 | `model` is rewritten to the upstream id before the call; the response is relayed unchanged. | Goose names ≠ OpenRouter ids |
| R8 | The OpenRouter base URL and API key are read at the limiter (`config.yaml` → `upstream`, `.env` → `OPENROUTER_API_KEY`). | key never lives in Goose |
| R16 | `OPENROUTER_API_KEY` is **the** standard name and is always read as `process.env.OPENROUTER_API_KEY`; `env.js` loads `.env` into `process.env` (real env wins), and `start.sh` exports it before exec. | one key name, one read path |
| R17 | All logging is JSON lines with a UTC `ts` in `logs/limiter.log` (next to the code): level, `rid`, access log; secrets redacted; 5 MB rotation. | one file, one timestamp standard |
| R18 | Several keys via `OPENROUTER_API_KEYS`; requests go to the healthy key with the fewest in-flight (ties round-robin); 401/403/429/5xx cool a key down and retry another. Models unchanged. | more throughput per key, evenly spread |
| R19 | `GET /model/info` (and `/v1/model/info`) serves the LiteLLM model-discovery shape locally: `{data:[{model_name, litellm_params, model_info}]}` with `id` (sha256 of the alias), `db_model`, `mode`, `base_model`, `max_input_tokens`, `max_output_tokens`, `supports_*`; `?litellm_model_id=<id>` filters, unknown id → 400. | Goose's LiteLLM provider installs the models from this endpoint |
| R9 | `stream: true` is relayed as SSE; `stream_options.include_usage` is forced; tokens are read from the usage frame. | streaming is the common case for Goose |
| R10 | Tokens are counted from the upstream `usage`; fallback `chars/4`. | quota must be honest |
| R11 | An upstream 429 returns the slot, waits `Retry-After` (or 1 s → 15 s backoff), retries twice. | the limiter must not wedge on an OpenRouter throttle |
| R12 | `GET /health`, `GET /health/liveliness`, `GET /stats`; every other path is proxied untouched. | observability with no config |
| R13 | Zero npm dependencies; Node stdlib only. | the phone has no build step |
| R14 | **No client-side key.** `RATE_LIMITER_KEY` was removed; `OPENROUTER_API_KEY` is the only secret the limiter holds, and incoming `Authorization` is ignored/replaced. | one key in the system, loopback-only listener |
| R20 | Configuration is `config.yaml` (read by the zero-dependency `yaml.js`); a JSON file still parses when `RATE_LIMITER_CONFIG` points at one. | YAML in one file, no npm |
| R15 | `x-ratelimit-queue-ms` and `x-ratelimit-model` response headers. | makes the wait visible |

## 3. Architecture

```
goose ──► server.js :4000 ──► https://openrouter.ai/api/v1
              │
              └── limiter.js   (one ModelLimiter per model, in-memory)
```

| module | responsibility | does NOT |
|---|---|---|
| `limiter.js` → `ModelLimiter` | state only: sliding rpm window, sliding tpm window, in-flight count, FIFO queue, stats | talk to the network |
| `server.js` | HTTP: read body, resolve the model, `acquire()`, call upstream, relay, `release(tokens)`, `/health`, `/stats`, proxy | hold limit state |
| `config.yaml` | listen, upstream, default, models, retry, queue | — |
| `start.sh` | background start/stop, health wait, pid file | — |

## 4. The limiting algorithm

- `reqStamps[]` — start timestamps inside `window_ms` (default 60 000). Pruned by timestamp.
- `tokenStamps[{t,n}]` — tokens counted inside the same window. Pruned by timestamp.
- `allowed(now)` = `active < maxParallel` **and** `rpm == 0 || reqStamps.length < rpm`
  **and** `tpm == 0 || tokensInWindow(now) < tpm`.
- `acquire()` pushes a queue item and calls `pump()`. `pump()` resolves as many
  queue items as are allowed, pushing a timer for the caller's `max_queue_ms`.
- `blockedFor(now)` = the time until the rpm/tpm window rolls; `schedulePump()`
  sets a single self-wakeup timer at that moment (no busy poll); `release()`
  re-pumps when the in-flight cap is what blocks the queue.
- `release(tokens)` → `recordTokens(tokens)` then `active -= 1`, then `pump()`.
- Rejected items increment `rejected` and reject with `QUEUE_TIMEOUT` / `QUEUE_FULL`.

## 5. API contract

| route | method | behaviour |
|---|---|---|
| `/v1/chat/completions` (also `/chat/completions`) | POST | limited: queue → upstream → tokens counted |
| `/v1/models`, `/models` | GET | proxied |
| `/health`, `/health/liveliness` | GET | `{ok, uptime_s, upstream, models, default}` |
| `/stats` | GET | `{uptime_s, limiters:{name:{rpm,tpm,max_parallel_requests,in_flight,queued,used_last_minute,tokens_last_minute,blocked_for_ms,served,rejected,tokens_total,avg_wait_ms}}}` |
| anything else | any | proxied untouched |

Error shape: `{ "error": { "message", "type", "code", "model" } }`.
429 carries `Retry-After` = `ceil(max_queue_ms/1000)`.

## 6. Config (`config.yaml`)

```yaml
listen:
  host: 127.0.0.1
  port: 4000
upstream:
  base_url: https://openrouter.ai/api/v1
  api_key_env: OPENROUTER_API_KEY
default:
  rpm: 19
  tpm: 500000
  max_parallel_requests: 2
models:
  goose-worker:
    upstream_model: particle-ai/particle-1:free
    rpm: 19
    tpm: 500000
    max_parallel_requests: 2
    max_input_tokens: 1000000
  goose-planner:
    upstream_model: nvidia/nemotron-3-ultra-550b-a55b:free
    rpm: 19
    tpm: 500000
    max_parallel_requests: 2
retry:
  upstream_429_retries: 5
  backoff_ms: 3000
  max_backoff_ms: 45000
queue:
  poll_ms: 100
  max_queue_ms: 60000
  max_queue: 200
```

Env overrides: `PORT`, `HOST`, `RATE_LIMITER_CONFIG`, `OPENROUTER_BASE_URL`.
`.env` is loaded without overriding an existing env var.

## 7. Non-functional

- Node v24, no dependencies ⇒ the repo is `git clone && node server.js`.
- Memory: O(requests per window) starts + token events; nothing persisted.
- Streaming is relayed chunk-by-chunk (no full buffering).
- One process, one thread — adequate for 19 rpm per model.

## 8. Acceptance

`node test.js` exits 0 with 12/12 assertions; a real call through the limiter
returns the upstream model and shows up in `/stats`; a `goose run` through the
limiter answers.
