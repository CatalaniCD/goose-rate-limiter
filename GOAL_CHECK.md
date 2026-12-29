# GOAL_CHECK — Goose rate limiter

**Goal:** create a rate limiter for Goose, based on Node.js, simple architecture;
Goose currently uses LiteLLM — check the config.yaml; the rate limiter should support
many models; the OpenRouter API URL and key are loaded at the rate limiter; Goose
interacts with the rate limiter.

| # | clause | evidence | ✅ |
|---|---|---|---|
| 1 | Node.js | `limiter.js`, `server.js` — plain `node` (v24), **no npm dependencies** | ✅ |
| 2 | simple architecture | 2 source files: state (`limiter.js`, ~150 lines) + HTTP (`server.js`, 279 lines); one JSON config | ✅ |
| 3 | checked LiteLLM's `config.yaml` | `/root/workspace/litellm/litellm_config.yaml` read: goose-worker → `particle-ai/particle-1:free`, goose-planner → `nvidia/nemotron-3-ultra-550b-a55b:free`, both rpm 19 / tpm 500000 / max_parallel 2; same numbers in `config.json`; `fallbacks`, `num_retries 3`, `cooldown_time 15` mapped to `retry` | ✅ |
| 4 | supports many models | any number of entries in `config.json → models`; each gets its own rpm / tpm / max_parallel bucket; unknown names → `*` default bucket (still limited); `/health` lists them; per-model counters in `/stats` | ✅ |
| 5 | OpenRouter URL + key loaded at the limiter | `config.json → upstream.base_url = https://openrouter.ai/api/v1`, `api_key_env = OPENROUTER_API_KEY`; `.env` (chmod 600) holds the key, `loadEnv()` reads it; `upstreamHeaders()` sets `Authorization: Bearer <key>` | ✅ |
| 6 | Goose interacts with the limiter | `~/.config/goose/config.yaml → LITELLM_HOST: http://localhost:4000/`; the limiter listens on 127.0.0.1:4000 — the address Goose already pointed at — and LiteLLM is stopped; `start_stack.sh` now starts the limiter (`GW_LITELLM=1` restores LiteLLM) | ✅ |
| 7 | queue instead of fail | FIFO queue, self-waking at the window roll, `max_queue_ms` 60 s → then 429 + `Retry-After` | ✅ |
| 8 | works end-to-end | `node test.js` **12/12**; real OpenRouter call through the limiter → `particle-ai/particle-1:free`, 105 tokens; `goose run` through the limiter answered `pong`; live at check time: `goose-worker served=45 · tokens=1,257,603 · rejected=0`, `goose-planner served=1`, `* served=0` | ✅ |
| 12 | `process.env.OPENROUTER_API_KEY` is the standard | `env.js` loads `.env` → `process.env` (real env wins); `server.js` reads `process.env.OPENROUTER_API_KEY`; `start.sh` exports `.env` before exec; `./start.sh` log: `[auth] OPENROUTER_API_KEY loaded from process.env (73 chars, sk-or-…)`; `.env` is a mirror of `.env.example` | ✅ |
| 13 | logging → `logs/limiter.log`, UTC | `logger.js` JSON lines with ISO-8601 UTC `ts` + level + `rid`; file at `goose-rate-limiter/logs/limiter.log`; live tail shows `{"ts":"2026-12-29T13:39:02.375Z","level":"info","msg":"request",...}` | ✅ |
| 14 | many OpenRouter keys, uniform | `keyring.js` reads `OPENROUTER_API_KEYS` + `OPENROUTER_API_KEY`; least-in-flight + round-robin (unit: 3 keys → 3× each); 401/403/429/5xx cooldown + retry next key; `/stats.keys[]`, `/health.keys_healthy` | ✅ |
| 15 | review fixes | graceful SIGTERM/SIGINT shutdown, upstream timeout, try/finally slot release, stream double-release guard, `Object.hasOwn`, config validation, `/health.ready`, access log, error `{error:{message,type,code}}` | ✅ |
| 11 | many models, live | `GET /v1/models` proxied → 460 OpenRouter models; a call to a second alias (`goose-planner`) is rewritten → `nvidia/nemotron-3-ultra-550b-a55b:free` and counted in its own bucket (its provider currently answers 404 — upstream, not the limiter) | ✅ |
| 9 | streaming | SSE relayed, `stream_options.include_usage` forced, usage read from the usage frame (+77 tokens test) | ✅ |
| 10 | upstream 429 | slot returned, `Retry-After` or exponential backoff (1 s → 15 s), 2 retries | ✅ |

**Verdict: 10/10 clauses met.**
