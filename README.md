# goose-rate-limiter

A small **Node.js rate limiter** that sits between Goose and OpenRouter.
Zero npm dependencies (Node stdlib only). It is a drop-in for the LiteLLM proxy
Goose was using: **same port (4000), same model names, same limits** — but it
can hold many models, and it **queues instead of failing**.

```
goose  ──►  http://127.0.0.1:4000  ──►  https://openrouter.ai/api/v1
             (this server)                (OpenRouter URL + key live here)
```

The OpenRouter base URL and API key are loaded **at the limiter** (config.yaml + .env),
so Goose only ever knows the limiter — and the limiter holds no client-facing key:
`OPENROUTER_API_KEY` is the only secret in the system.

---

## Files

| file | lines | what it is |
|---|---:|---|
| `limiter.js` | 202 | `ModelLimiter` — pure in-memory state: rpm window, tpm window, max parallel, FIFO queue. No I/O. |
| `env.js` | 93 | the only `.env` reader: `require('./env')` puts `.env` into `process.env` (real env wins). |
| `logger.js` | 83 | JSON-line logging to `logs/limiter.log` with UTC `ts`, level, request id; secrets redacted. |
| `keyring.js` | 147 | one key or many (`OPENROUTER_API_KEYS`), least-in-flight + round-robin spread, per-key cooldown. |
| `server.js` | 553 | OpenAI-compatible HTTP server: limits `/v1/chat/completions`, proxies everything else, `/health`, `/stats`, `/model/info`. |
| `config.yaml` | 39 | listen host/port, upstream URL, default + per-model limits, retry, queue, per-model context/capabilities. |
| `yaml.js` | 92 | ~90-line YAML reader (`parseYaml`) — enough for `config.yaml`, no npm. A JSON config is still accepted. |
| `test.js` | 376 | dependency-free test runner: 8 unit tests + 1 end-to-end test (mock upstream). |
| `start.sh` | 79 | start/stop the limiter in the background with a health wait; logs in `logs/`. |
| `.env` | 24 | `OPENROUTER_API_KEY` (chmod 600), optional `OPENROUTER_API_KEYS`. |
| `README.md` | this | |

## Docs

| artifact | what it holds |
|---|---|
| [`docs/intent.md`](docs/intent.md) | the problem, what is wanted, constraints, open questions |
| [`docs/spec.md`](docs/spec.md) | R1–R20 requirements, architecture, API contract, config, acceptance |
| [`docs/plan.md`](docs/plan.md) | files that change, order of work, risks, proof |
| [`docs/testing.md`](docs/testing.md) | the 16 checks, evidence, gaps |
| [`docs/review.md`](docs/review.md) | the bug / security / compliance passes and their findings |
| [`docs/goose-custom-provider-guideline.md`](docs/goose-custom-provider-guideline.md) | step-by-step: add the limiter in Goose as a **custom provider** (`goose configure` → Custom Providers) and test it |

## How it works

**Per model** (key = the model name Goose sends) the limiter keeps:

- `rpm` — requests per rolling 60 s window (timestamps pruned by time),
- `tpm` — tokens per rolling 60 s window (counted from the `usage` the upstream returns),
- `max_parallel_requests` — in-flight cap,
- a **FIFO queue** in front of all three: a request that would exceed a limit waits,
  it does not fail. Only if it waits longer than `max_queue_ms` (60 s) or the queue is
  full (`max_queue` 200) does the client get `429` + `Retry-After`.

A blocked queue **wakes itself** at the moment the window rolls (`blockedFor()` →
`setTimeout`), and `release()` re-pumps when a slot frees, so there is no busy poll.

**Tokens.** Non-streaming: read from `usage.total_tokens` in the response.
Streaming: the limiter forces `stream_options.include_usage = true`, relays the SSE
chunks, and reads the usage frame. If the upstream never sends usage, it falls back to
`chars / 4`.

**Upstream 429.** The limiter gives the concurrency slot back, waits `Retry-After` (or
exponential backoff 1 s → 15 s, 2 retries), and retries the same call. It never wedges
on an OpenRouter throttle.

**Model aliases.** Goose sends `goose-worker` / `goose-planner`; the limiter rewrites
`model` to the upstream id (`particle-ai/particle-1:free`,
`nvidia/nemotron-3-ultra-550b-a55b:free`) before calling OpenRouter. Any model name
Goose sends that is not in `config.yaml` goes to the `*` default bucket — still limited,
passed straight through.

## Logging — `logs/limiter.log`

JSON lines, UTC timestamps, written next to the code (`goose-rate-limiter/logs/`):

```json
{"ts":"2026-12-29T13:39:02.375Z","level":"info","msg":"request",
 "rid":"r2","method":"POST","path":"/v1/chat/completions",
 "status":200,"ms":3339}
```

- `ts` is always ISO-8601 UTC; `level` is debug / info / warn / error.
- every request gets `rid`, method, path, status, ms (access log).
- startup: `auth` (key count + source), `listening`, `models`;
  shutdown: `shutdown` / `shutdown complete`; failures: `warn` / `error`.
- `sk-or-…` keys, `authorization` and `api_key` fields are redacted — the
  logger never writes a secret.
- rotation at 5 MB (`RATE_LIMITER_LOG_MAX_BYTES`) to `limiter.log.1`.
- `LOG_LEVEL=debug|info|warn|error`; `RATE_LIMITER_LOG_DIR` to move the dir.

`start.sh` writes the child process stdout/stderr to
`logs/limiter.out.log` and the pid to `logs/limiter.pid`.

## Multiple OpenRouter keys (uniform spread)

Set one key in `OPENROUTER_API_KEY`, or several comma separated in
`OPENROUTER_API_KEYS` (both are read; duplicates dropped):

```
OPENROUTER_API_KEY="sk-or-v1-aaa…"
OPENROUTER_API_KEYS="sk-or-v1-bbb…,sk-or-v1-ccc…"
```

`keyring.js` hands each request the healthy key with the **fewest
in-flight requests**, ties broken round-robin — so load is spread evenly
across keys. The models do not change: keys belong to the upstream.

- a key answering 401/403 is cooled for 60 s, 429 for 15 s (or the
  `Retry-After` the upstream sent), 5xx for 5 s; it is skipped while cooling
  and the request is retried on the next key (up to `upstream_429_retries`).
- no healthy key → `503 keyring_empty`.
- `/stats → keys[]` shows per-key `id` (sha256 prefix, never the key),
  `in_flight`, `healthy`, `cooldown_ms`, `requests`, `failures`.
- `/health → keys`, `keys_healthy`, `ready`.

## Routes

| route | behaviour |
|---|---|
| `POST /v1/chat/completions` (also `/chat/completions`) | **limited** — queue → upstream → tokens counted |
| `GET /model/info` (also `/v1/model/info`) | **local** — LiteLLM model discovery: `{data:[{model_name, litellm_params, model_info}]}`; Goose's LiteLLM provider reads it to install the model list. `?litellm_model_id=<sha256>` filters to one deployment (`400` when unknown) |
| `GET /v1/models` | proxied to OpenRouter |
| any other path | proxied untouched |
| `GET /health`, `/health/liveliness` | `{ok, ready, uptime_s, upstream, models, keys, keys_healthy, default}` |
| `GET /stats` | per-model live counters (`served`, `tokens_total`, `tokens_last_minute`, `used_last_minute`, `in_flight`, `queued`, `blocked_for_ms`, `avg_wait_ms`, `rejected`) + `keys[]` (id, in_flight, healthy, cooldown_ms, requests, failures) |

Response headers on a limited call: `x-ratelimit-queue-ms` (how long it waited in the
queue) and `x-ratelimit-model` (the model name Goose asked for).

## Config — `config.yaml`

The whole configuration is one YAML file (`config.yaml`). A JSON file is still read
if you point `RATE_LIMITER_CONFIG` at one — the parser checks for a leading `{`.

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

## Add a model

Add an entry under `models:` in `config.yaml`:

```yaml
  goose-fast:
    upstream_model: meta-llama/llama-3.3-70b-instruct:free
    rpm: 10
    tpm: 200000
    max_parallel_requests: 1
```

then `./start.sh --stop && ./start.sh`. `default:` is the bucket for any other model
name (so an unknown model is still limited, never unlimited). `yaml.js` is a small
reader, not a full YAML implementation: nested mappings, scalars, quoted strings,
comments and inline `{...}` / `[...]` values.

### Context size and capabilities (`/model/info`)

Goose's LiteLLM provider calls `GET /model/info` to install the models and reads
`model_info.max_input_tokens`, `supports_vision` and `supports_prompt_caching`. Set
them per model in `config.yaml`:

```yaml
  goose-worker:
    upstream_model: particle-ai/particle-1:free
    rpm: 19
    tpm: 500000
    max_parallel_requests: 2
    max_input_tokens: 1000000     # the real window for particle-1, not 128k
    max_output_tokens: 16384
    supports_vision: false
    supports_prompt_caching: false
```

Defaults when omitted: `max_input_tokens` 128000, `max_output_tokens` 16384, the
supports flags `false`, `supports_function_calling` `true` (set it `false` to turn
it off). Restart the limiter after editing (`./start.sh --stop && ./start.sh`).
On the Goose side, `GOOSE_CONTEXT_LIMIT` (env or config.yaml) overrides the context
limit for the main model regardless of `/model/info`.

`/model/info` shape (LiteLLM-compatible):

```json
{"data":[{
  "model_name": "goose-worker",
  "litellm_params": {"model": "particle-ai/particle-1:free"},
  "model_info": {
    "id": "<sha256 of the alias>", "db_model": false, "mode": "chat",
    "base_model": "particle-ai/particle-1:free",
    "max_input_tokens": 1000000, "max_output_tokens": 16384,
    "supports_prompt_caching": false, "supports_vision": false,
    "supports_function_calling": true
  }
}]}
```

`id` is a hash of the alias (never a key); `GET /model/info?litellm_model_id=<id>`
returns that one deployment, matching LiteLLM's filter.

## Run

```bash
cd /root/workspace/goose-rate-limiter
./start.sh              # background on 127.0.0.1:4000, waits for /health, log in logs/
./start.sh --foreground # in this terminal
./start.sh --stop
curl -s http://127.0.0.1:4000/health | jq
curl -s http://127.0.0.1:4000/stats  | jq
```

### Env — one standard: `process.env.OPENROUTER_API_KEY`

`.env` is a mirror of `.env.example` (chmod 600, gitignored) and holds the key:

```
OPENROUTER_API_KEY="sk-or-…"
```

That is the only key: there is **no client-side key**. Requests from Goose (or anything
else on the loopback interface) need no `Authorization` header — the limiter replaces it
with the OpenRouter key before forwarding. `RATE_LIMITER_KEY` is gone.

Two rules, enforced by `env.js` (and by `start.sh` before it execs node):

1. `.env` is **loaded into `process.env`**, never read directly by the code — every
   reader does `process.env.OPENROUTER_API_KEY`.
2. A variable already set in the real environment **wins** over `.env`
   (an empty string counts as unset).

`server.js` → `API_KEY = process.env.OPENROUTER_API_KEY` and sends
`Authorization: Bearer <key>` upstream on every call. The incoming request's
`Authorization` header is never forwarded (Goose never sees the key).

Env overrides: `PORT`, `HOST`, `RATE_LIMITER_CONFIG` (default `./config.yaml`),
`OPENROUTER_BASE_URL`, `RATE_LIMITER_ENV_FILE` (default `./.env`),
`UPSTREAM_TIMEOUT_MS` (default 120000), `LOG_LEVEL`, `RATE_LIMITER_LOG_DIR`,
`RATE_LIMITER_LOG_MAX_BYTES`.

**Shutdown.** `SIGTERM` / `SIGINT` stop accepting, drain, log
`shutdown` → `shutdown complete`, and exit. `start.sh --stop` sends it.

## Wiring Goose

`~/.config/goose/config.yaml` already points Goose at the gateway:

```yaml
active_provider: litellm          # the OpenAI-compatible HTTP client in goose
providers:
  litellm:
    model: goose-worker
LITELLM_HOST: http://localhost:4000/
```

Because the limiter takes the **same port** the LiteLLM proxy did, no Goose change is
needed beyond the host above — the limiter is the gateway. `../start_stack.sh` now starts
the limiter by default (`GW_LITELLM=1 ./start_stack.sh` restores LiteLLM).

**Custom provider route (recommended):** `goose configure` → *Custom Providers* →
*Add A Custom Provider* → OpenAI Compatible, API URL `http://127.0.0.1:4000`,
no auth, models `goose-worker, goose-planner`, base path `v1/chat/completions`.
That writes `~/.config/goose/custom_providers/custom_goose-rate-limiter.json` and
makes Goose use it as `custom_goose-rate-limiter`. Full walkthrough (screen by
screen + test commands):
[`docs/goose-custom-provider-guideline.md`](docs/goose-custom-provider-guideline.md).

To run the limiter on a different port (leaving LiteLLM on 4000), set `listen.port`
in `config.yaml` (e.g. 4001) and `LITELLM_HOST: http://localhost:4001/`.

## Tests

```bash
node test.js        # 16 assertions, no framework
```

Covers: `env.js` (`.env` → `process.env`, real env wins), `keyring` (4 keys parsed,
3 keys used 3×, 429 cools a key), `logger` redaction, rpm window (4 requests at rpm 2
take ~1 s), `max_parallel_requests` (peak 1), tpm window (waits once the window is
full), queue timeout → `QUEUE_TIMEOUT`,
and an end-to-end run with a mock upstream: `/health`, 4 concurrent calls all 200 with
rpm 2 enforced, model alias rewritten, `x-ratelimit-queue-ms`, `/stats`, unknown model →
`*` bucket, `stream:true` SSE relay + usage counted from the usage frame (+77 tokens).

**Measured 2026-12-29:** 16/16 passed; a real OpenRouter call through the limiter
returned `particle-ai/particle-1:free` with `x-ratelimit-queue-ms: 0`, 105 tokens
counted; a `goose run` through the limiter answered `pong` with 4 served calls.

## Limits chosen (from `../litellm/litellm_config.yaml`)

| model | upstream | rpm | tpm | max parallel |
|---|---|---:|---:|---:|
| goose-worker | particle-ai/particle-1:free | 19 | 500 000 | 2 |
| goose-planner | nvidia/nemotron-3-ultra-550b-a55b:free | 19 | 500 000 | 2 |
| `*` default | whatever was asked | 19 | 500 000 | 2 |

Retry: `upstream_429_retries 5`, `network_retries 2`, backoff 3 s → 45 s
(429/401/403) and 1 s → 2 s for a dropped or timed-out upstream socket. Queue:
poll 100 ms, `max_queue_ms` 60 s, `max_queue` 200.

**No 502 on a cold first call.** A dropped/timed-out upstream connection is retried
(`network_retries`, default 2) before the limiter answers `502` — the first call of a
goose session is large, and OpenRouter does cut it. The startup log line `listening`
records the config file actually used (`config: …/config.yaml`), and the limiter reads
nothing outside its own directory: `config.yaml`, `.env`, `logs/` only.

**Note (2026-12-28):** `nvidia/nemotron-3-ultra-550b-a55b:free` is served with a 404
by its upstream provider (Nvidia) — an availability problem on OpenRouter's side, not
the limiter: the alias is rewritten, the call is counted (`goose-planner served=1,
tokens=22`), and `GET /v1/models` (proxied, 460 models) still lists it.

`GET /v1/models` is proxied straight through and currently returns 460 OpenRouter models.

## License

[MIT](LICENSE) © 2026 goose-rate-limiter contributors.

## Repo layout

```
goose-rate-limiter/
├── limiter.js        # the state machine (rpm / tpm / parallel / queue)
├── env.js            # the only .env reader → process.env (OPENROUTER_API_KEY)
├── keyring.js        # one or many keys: least-in-flight + round-robin, cooldown
├── logger.js         # UTC ISO-8601 JSON lines → logs/limiter.log, redacted
├── server.js         # the HTTP gateway (limits, proxy, /health, /stats)
├── config.yaml       # listen, upstream, models, retry, queue
├── yaml.js           # tiny YAML reader for config.yaml (no npm)
├── .env.example      # copy to .env (gitignored)
├── test.js           # node test.js → 16/16
├── start.sh          # start/stop in the background
├── LICENSE           # MIT
├── README.md
└── docs/
    └── intent.md  spec.md  plan.md  testing.md  review.md  goose-custom-provider-guideline.md
```

## Repository

| | |
|---|---|
| remote | `origin` → <https://github.com/CatalaniCD/nodejs-llm-rate-limiter> |
| branch | `master` (tracks `origin/master`) |
| history | `8c47cd1` initial → `bb19958` multi-key keyring + UTC logging |
| docs | `docs/` — intent, spec, plan, testing, review |

```bash
git fetch origin
git status                  # working tree is clean
git push origin master      # push the implementation commit
```
