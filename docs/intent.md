# Intent — goose-rate-limiter

> Stage 1 (Plan) artifact: what is wanted, why, and under which constraints.
> Committed before the spec.

- **Date:** 2026-12-28
- **Author:** owner, Goose session
- **Status:** accepted → built (see [`spec.md`](spec.md), [`plan.md`](plan.md))

## Problem

Goose (the agent) reaches its model through the **LiteLLM** proxy on
`127.0.0.1:4000`. That works, but:

1. LiteLLM is a Python service (venv, ~45–75 s cold start) with a router config
   that is awkward to change and does not belong to this repo.
2. When a model is throttled, LiteLLM **fails the request**. A multi-turn agent
   then breaks mid-task instead of simply running slower.
3. The OpenRouter base URL and API key live in LiteLLM's config; Goose should
   only ever know one address.

## What is wanted (the originator's words)

> A rate limiter for Goose, based on Node.js, simple architecture. Goose
> currently uses LiteLLM — check the config.yaml. The rate limiter should
> support many models. The OpenRouter API URL and API key are loaded at the
> rate limiter; Goose interacts with the rate limiter.

## Proposed outcome

A dependency-free Node.js gateway that:

- listens on the address Goose already uses (`127.0.0.1:4000`) — a drop-in for
  LiteLLM, no Goose change required;
- enforces, **per model**, requests/minute, tokens/minute and a max-parallel
  cap taken from the existing LiteLLM config (rpm 19 · tpm 500 000 · parallel 2);
- **queues** a request that would exceed a limit and only fails it (429 +
  `Retry-After`) after a bounded wait, so the agent is slowed, not broken;
- holds an arbitrary number of models, with a `*` default bucket so an unknown
  model name is still limited;
- owns the OpenRouter URL and API key (`config.yaml` + `.env`), rewriting the
  Goose model name (`goose-worker`) to the upstream id
  (`particle-ai/particle-1:free`).

## Affected users and systems

| who | effect |
|---|---|
| Goose (agent) | continues to send `goose-worker` / `goose-planner` to `localhost:4000`; gets a 200 after waiting instead of a 429 |
| operator | starts/stops the gateway with `./start.sh`; watches `/health` and `/stats` |
| OpenRouter | receives calls with the key the limiter holds, never more than the per-model limits allow |
| LiteLLM | retired from the path (kept in the repo history; `GW_LITELLM=1 ./start_stack.sh` restores it) |

## Constraints

- **Node.js only, zero npm dependencies** (stdlib `http`, `https`, `fs`, `path`, `url`).
- Same port and model names as the LiteLLM proxy → Goose config unchanged.
- Limits copied from `../litellm/litellm_config.yaml` (single source of truth).
- The OpenRouter key stays out of the repo (`.env`, chmod 600, gitignored).
- Must handle streaming (`stream: true`) and count tokens honestly.
- Must handle an upstream 429 without wedging.

## Open questions (carried forward)

- Should the limiter later restrict which models on the key can be reached
  (allow-list instead of pass-through for unknown names)?
- Persistent counters across restarts, or is in-memory enough (today: in-memory)?
- Multi-tenant keys if more than Goose uses it (dropped: the limiter holds only
  `OPENROUTER_API_KEY`; the listener is loopback-only).
