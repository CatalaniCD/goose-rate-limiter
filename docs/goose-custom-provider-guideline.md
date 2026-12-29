# Running goose-rate-limiter with Goose — install guideline

This is the step-by-step recipe for putting the limiter in front of Goose as a
**custom provider** (the `goose configure` → *Custom Providers* path) and proving
it works.

```
goose ──► http://127.0.0.1:4000 ──► https://openrouter.ai/api/v1
           (this server)                (key lives here, .env)
```

---

## 0. Prerequisites

- Node.js (`node -v`) — no npm packages are installed; the server is stdlib only.
- The `goose` CLI on `PATH` (`goose --version`).
- `OPENROUTER_API_KEY` in `goose-rate-limiter/.env` (chmod 600, gitignored).
  This is the only secret in the system — Goose never sees a key.

---

## 1. Start the limiter

```bash
cd /root/workspace/goose-rate-limiter
./start.sh                 # background, waits for /health
curl -s http://127.0.0.1:4000/health    # {"ok":true,"ready":true,...}
```

- `./start.sh --stop` stops it; `./start.sh --foreground` runs in the terminal.
- Logs: `logs/limiter.log` (JSON lines), pid in `logs/limiter.pid`.
- Listen address/port is in `config.yaml` (`listen.host` 127.0.0.1, `listen.port` 4000).

---

## 2. Add it in Goose as a custom provider (`goose configure`)

```bash
goose configure
```

Pick these answers (arrow keys + Enter):

| prompt | answer |
|---|---|
| What would you like to configure? | **Custom Providers** |
| What would you like to do? | **Add A Custom Provider** |
| What type of API is this? | **OpenAI Compatible** |
| What should we call this provider? | `goose-rate-limiter` |
| Provider API URL: | `http://127.0.0.1:4000` |
| Does this provider require authentication? | **No** (the limiter takes no client key) |
| Available models (separate with commas): | `goose-worker, goose-planner` |
| Does this provider support streaming responses? | **Yes** |
| API base path (optional, press Enter to skip): | `v1/chat/completions` |
| Does this provider require custom headers? | **No** |
| Which model should be the default? | `goose-worker` |
| Would you like to add environment variables? | **No** |

On success Goose prints:

```
— Custom provider added: goose-rate-limiter
— Configuration saved successfully to /root/.config/goose/config.yaml
```

What it writes:

- `~/.config/goose/custom_providers/custom_goose-rate-limiter.json`
  (the `name` gets a `custom_` prefix):
  ```json
  {
    "name": "custom_goose-rate-limiter",
    "engine": "openai",
    "display_name": "goose-rate-limiter",
    "api_key_env": "",
    "base_url": "http://127.0.0.1:4000",
    "base_path": "v1/chat/completions",
    "requires_auth": false,
    "supports_streaming": true,
    "models": [{"name": "goose-worker", ...}, {"name": "goose-planner", ...}]
  }
  ```
- `~/.config/goose/config.yaml`: a `providers.custom_goose-rate-limiter` block and
  `active_provider: custom_goose-rate-limiter`.

> If `goose configure` is run twice with the same name, Goose creates a second
> file with a `_1` suffix and makes it active. Delete the duplicate JSON and fix
> `active_provider` / the `providers:` key to keep one entry.

### Equivalent without the TUI (config-file route)

Create `~/.config/goose/custom_providers/custom_goose-rate-limiter.json` by hand:

```json
{
  "name": "custom_goose-rate-limiter",
  "engine": "openai",
  "display_name": "goose-rate-limiter",
  "api_key_env": "",
  "base_url": "http://127.0.0.1:4000",
  "base_path": "v1/chat/completions",
  "requires_auth": false,
  "supports_streaming": true,
  "headers": null,
  "models": [
    {"name": "goose-worker", "context_limit": 1000000},
    {"name": "goose-planner", "context_limit": 128000}
  ]
}
```

Then point Goose at it (or pick it in `goose configure` → *Configure Providers*):

```yaml
active_provider: custom_goose-rate-limiter
providers:
  custom_goose-rate-limiter:
    enabled: true
    model: goose-worker
    configured: true
```

### The other existing wiring (LiteLLM provider)

`config.yaml` also carries the pre-existing `litellm` provider
(`LITELLM_HOST: http://localhost:4000/`). Because the limiter took over LiteLLM's
port (4000), that route works too; it is a second way to reach the same server
and uses `GET /model/info` for context/capability metadata. Pick **one** —
don't mix custom provider + litellm provider for the same endpoint.

---

## 3. Test it

A quick non-interactive session with the custom provider:

```bash
cd /root/workspace/goose-rate-limiter
goose run --provider custom_goose-rate-limiter --model goose-worker \
  -t "Reply with exactly one word: pong" -q --no-session
```

Then confirm the traffic hit the limiter:

```bash
curl -s http://127.0.0.1:4000/stats
tail -n 5 logs/limiter.log
```

**Verified 2026-12-29:** `goose run` with `--provider custom_goose-rate-limiter
--model goose-worker` completed normally (session completed, 12 s, 6701 tokens);
the limiter logged `POST /v1/chat/completions 200` and served the turn.
One transient `429 KEYRING_COOLING` was retried by Goose's own retry and the
session still finished (the limiter also retries upstream 429s:
`upstream retry` lines in the log).

Also check that the limiter enforces its limits (rpm 19, tpm 500000, parallel 2
per model) via `GET /stats` — `served`, `in_flight`, `queued`, `rejected` and
`keys[]` are all exposed there.

---

## 4. Day-to-day

```bash
./start.sh --stop && ./start.sh     # after editing config.yaml (models, limits)
./start.sh --stop                   # stop the limiter
```

- Add a model: add an entry under `models:` in `config.yaml`, restart the
  limiter, then re-add the model in the custom provider (or edit its JSON).
- Unknown model names fall into the `*` default bucket — still limited, passed
  through.
- Change the port: edit `listen.port` in `config.yaml` (e.g. 4001) and set the
  custom provider's API URL to `http://127.0.0.1:4001`.
- Run `node test.js` for the 16-case unit + end-to-end suite (no framework).
