# goose-rate-limiter — summary

A ~200-word summary of the Node.js rate limiter that sits between Goose and OpenRouter.

---

**goose-rate-limiter** is a small Node.js gatekeeper between Goose and OpenRouter. It replaces the LiteLLM proxy on the same port (127.0.0.1:4000), so Goose needed no change: it still sends `goose-worker` or `goose-planner`, and the limiter rewrites the name to the OpenRouter model id before forwarding. The OpenRouter base URL and API key now live at the limiter (`config.json` + `.env`), not in Goose.

The architecture is two files and zero npm dependencies. `limiter.js` keeps, per model, a rolling 60-second request window (rpm), a token window (tpm), an in-flight cap (max parallel) and a FIFO queue. A request that would exceed a limit waits instead of failing; only after 60 seconds does it get a 429 with `Retry-After`. The queue wakes itself exactly when the window rolls. Any model not listed falls into a `*` default bucket, so nothing is ever unlimited. Tokens are counted from upstream `usage`, and for streams the limiter forces `include_usage` and reads the usage frame. Upstream 429s are retried with `Retry-After` or exponential backoff.

Verified: 12/12 tests, a live OpenRouter call, a `goose run` through it, and ~1.26M tokens served with zero rejections.
