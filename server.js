'use strict';
/**
 * server.js — OpenAI-compatible rate limiter in front of OpenRouter.
 *
 *   goose → 127.0.0.1:4000 (this server) → https://openrouter.ai/api/v1
 *
 * Per-model: requests/minute, tokens/minute, max parallel requests, and
 * a FIFO queue that waits instead of failing. Several OpenRouter keys
 * (OPENROUTER_API_KEYS) are spread round-robin across requests.
 *
 * Routes: POST /v1/chat/completions  (limited)
 *         GET  /v1/models            (proxied)
 *         GET  /model/info           (local, LiteLLM model discovery)
 *         GET  /health · /stats      (local)
 *         *                          (proxied, untouched)
 */
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { ModelLimiter } = require('./limiter');
const { env, envSource, ENV_FILE } = require('./env');
const log = require('./logger');
const { KeyRing, parseKeys } = require('./keyring');
const { parseYaml } = require('./yaml');

const DIR = __dirname;

// ---------- config ----------
/**
 * Parse config text: JSON when it looks like JSON, else YAML.
 * @param {string} raw file contents
 * @return {object} the parsed config
 */
function parseConfig(raw) {
  const t = raw.trim();
  if (t.startsWith('{')) return JSON.parse(raw);
  return parseYaml(raw);
}

/**
 * Read and sanity-check config.yaml.
 * @return {object} the parsed config
 */
const CFG_FILE = process.env.RATE_LIMITER_CONFIG ||
  path.join(DIR, 'config.yaml');

function loadConfig() {
  const file = CFG_FILE;
  let cfg;
  try {
    cfg = parseConfig(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`cannot read config ${file}: ${e.message}`);
  }
  const port = cfg.listen && cfg.listen.port;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('config: listen.port must be an integer 1..65535');
  }
  if (!cfg.upstream || typeof cfg.upstream.base_url !== 'string') {
    throw new Error('config: upstream.base_url is required');
  }
  for (const k of ['rpm', 'tpm', 'max_parallel_requests', 'window_ms']) {
    const v = (cfg.default || {})[k];
    if (v !== undefined && !Number.isFinite(v)) {
      throw new Error(`config: default.${k} must be a number`);
    }
  }
  if (cfg.models !== undefined && typeof cfg.models !== 'object') {
    throw new Error('config: models must be an object');
  }
  return cfg;
}

const CFG = loadConfig();
const PORT = Number(env('PORT', CFG.listen.port));
const HOST = env('HOST', CFG.listen.host || '127.0.0.1');
const UPSTREAM = env('OPENROUTER_BASE_URL', CFG.upstream.base_url)
  .replace(/\/+$/, '');
const UPSTREAM_TIMEOUT_MS = Number(env('UPSTREAM_TIMEOUT_MS', 120000));
const RETRY = CFG.retry || {};
const QUEUE = CFG.queue || {};

// OpenRouter keys: OPENROUTER_API_KEY (the standard) or OPENROUTER_API_KEYS
const KEYS = parseKeys();
const RING = new KeyRing(KEYS);

// ---------- limiters ----------
const limiters = new Map();

function limiterFor(key, cfg) {
  if (!limiters.has(key)) {
    const merged = Object.assign({}, CFG.default || {}, cfg || {}, {
      window_ms: QUEUE.window_ms,
      max_queue_ms: QUEUE.max_queue_ms,
      max_queue: QUEUE.max_queue,
    });
    limiters.set(key, new ModelLimiter(key, merged));
  }
  return limiters.get(key);
}
for (const [name, m] of Object.entries(CFG.models || {})) {
  limiterFor(name, m);
}
limiterFor('*', CFG.default);

function resolveModel(requested) {
  const models = CFG.models || {};
  if (Object.hasOwn(models, requested)) {
    const m = models[requested];
    return {
      limiter: limiterFor(requested, m),
      upstreamModel: m.upstream_model || requested,
    };
  }
  return { limiter: limiters.get('*'), upstreamModel: requested };
}

/**
 * Stable deployment id, like LiteLLM's model_info.id (never the key).
 * @param {string} name model alias
 * @return {string} sha256 hex of the alias
 */
function modelId(name) {
  return crypto.createHash('sha256').update(String(name)).digest('hex');
}

/**
 * LiteLLM-compatible /model/info payload: {data:[{model_name,
 * litellm_params, model_info:{id, db_model, mode, ...}}]}. Goose's
 * LiteLLM provider calls GET /model/info to install the model list and
 * reads model_name, model_info.max_input_tokens, supports_vision and
 * supports_prompt_caching.
 * @param {string|null} onlyId optional litellm_model_id filter
 * @return {{data: Array<object>}}
 */
function modelInfo(onlyId) {
  const data = [];
  for (const [name, m] of Object.entries(CFG.models || {})) {
    const id = modelId(name);
    if (onlyId && id !== onlyId) continue;
    data.push({
      model_name: name,
      litellm_params: { model: m.upstream_model || name },
      model_info: {
        id,
        db_model: false,
        mode: 'chat',
        base_model: m.upstream_model || name,
        max_input_tokens: Number(m.max_input_tokens || 128000),
        max_output_tokens: Number(m.max_output_tokens || 16384),
        supports_prompt_caching: m.supports_prompt_caching === true,
        supports_vision: m.supports_vision === true,
        supports_function_calling:
          m.supports_function_calling !== false,
      },
    });
  }
  return { data };
}

// keep the queue moving as windows expire
setInterval(() => {
  for (const l of limiters.values()) {
    if (l.queue.length) l.pump();
  }
}, QUEUE.poll_ms || 100).unref();

// ---------- helpers ----------
function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendError(res, code, message, type, errCode) {
  return sendJSON(res, code, {
    error: { message, type, code: errCode || type },
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

function estimateTokens(text) {
  return Math.max(1, Math.ceil((text || '').length / 4));
}

function usageTokens(json) {
  const u = json && json.usage;
  if (!u) return 0;
  if (u.total_tokens) return u.total_tokens;
  return (u.prompt_tokens || 0) + (u.completion_tokens || 0);
}

function getUpstreamHeaders(key, incoming) {
  const h = { 'content-type': 'application/json' };
  if (key) h.authorization = `Bearer ${key}`;
  if (incoming['http-referer']) h['http-referer'] = incoming['http-referer'];
  if (incoming['x-title']) h['x-title'] = incoming['x-title'];
  return h;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function retryAfterMs(up) {
  const ra = up.headers['retry-after'];
  if (!ra) return null;
  const n = Number(ra);
  if (!isNaN(n)) return n * 1000;
  const t = Date.parse(ra);
  return isNaN(t) ? null : Math.max(0, t - Date.now());
}

/** One call to the upstream. Resolves {status, headers, body|stream}. */
function callUpstream(method, urlPath, headers, bodyStr) {
  return new Promise((resolve, reject) => {
    const u = new URL(UPSTREAM + urlPath);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method, headers }, (up) => resolve({ up }));
    req.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
      req.destroy(new Error('upstream timeout'));
    });
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

// ---------- the limited endpoint ----------
function relayStream(upRes, res, limiter, entry, waited, requested) {
  res.writeHead(upRes.statusCode, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-ratelimit-queue-ms': String(waited | 0),
    'x-ratelimit-model': requested,
  });
  let chars = 0;
  let usage = 0;
  let buf = '';
  let released = false;
  const finish = (n) => {
    if (released) return;
    released = true;
    RING.release(entry, { status: upRes.statusCode });
    limiter.release(n);
  };
  upRes.on('data', (chunk) => {
    chars += chunk.length;
    res.write(chunk);
    buf += chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith('data:')) continue;
      const d = line.slice(5).trim();
      if (!d || d === '[DONE]') continue;
      try {
        const j = JSON.parse(d);
        if (j.usage && j.usage.total_tokens) usage = j.usage.total_tokens;
      } catch { /* partial frame */ }
    }
  });
  upRes.on('end', () => {
    res.end();
    finish(usage || Math.max(1, Math.ceil(chars / 4)));
  });
  upRes.on('error', () => {
    try { res.end(); } catch { /* already closed */ }
    finish(0);
  });
  res.on('close', () => {
    if (res.writableEnded) return;
    upRes.destroy();
    finish(usage || Math.max(1, Math.ceil(chars / 4)));
  });
}

async function handleChat(req, res, rid) {
  let raw;
  try {
    raw = await readBody(req);
  } catch {
    return sendError(res, 400, 'bad body', 'bad_request');
  }
  let payload;
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    return sendError(res, 400, 'invalid json', 'bad_request');
  }
  const requested = payload.model;
  if (!requested) {
    return sendError(res, 400, 'model is required', 'bad_request');
  }
  const { limiter, upstreamModel } = resolveModel(requested);
  payload.model = upstreamModel;
  const streaming = payload.stream === true;
  if (streaming && !payload.stream_options) {
    payload.stream_options = { include_usage: true };
  }
  const bodyStr = JSON.stringify(payload);

  let waited;
  try {
    waited = await limiter.acquire();
  } catch (e) {
    res.setHeader('retry-after',
      String(Math.ceil((limiter.maxWaitMs || 60000) / 1000)));
    log.warn('queue rejected', { rid, model: requested, code: e.code });
    return sendError(res, 429,
      `rate limiter: ${e.code} for model ${requested}`,
      'rate_limit_error', e.code);
  }

  const maxRetries = RETRY.upstream_429_retries ?? 2;
  const maxNetRetries = RETRY.network_retries ?? 2;
  let attempt = 0;
  let netAttempt = 0;

  while (true) {
    const entry = RING.acquire();
    if (!entry) {
      limiter.release(0);
      if (!RING.size()) {
        return sendError(res, 503, 'no OpenRouter API key configured',
          'keyring_empty', 'KEYRING_EMPTY');
      }
      const waitMs = Math.max(1000, RING.soonestCooldownMs());
      res.setHeader('retry-after', String(Math.ceil(waitMs / 1000)));
      log.warn('keyring cooling', { rid, wait_ms: waitMs });
      return sendError(res, 429, 'all OpenRouter keys are cooling down',
        'rate_limit_error', 'KEYRING_COOLING');
    }
    let upRes;
    try {
      const headers = getUpstreamHeaders(entry.key, req.headers);
      const out = await callUpstream('POST', '/chat/completions',
        headers, bodyStr);
      upRes = out.up;
    } catch (e) {
      // A dropped/timed-out upstream socket is retried: the first call of a
      // goose session is large, and OpenRouter does cut it. Short budget so
      // the client sees an answer, not a 502 after minutes.
      if (netAttempt < maxNetRetries) {
        const wait = Math.min(1000 * 2 ** netAttempt, 8000);
        RING.release(entry, { status: 502, retryAfterMs: wait });
        netAttempt += 1;
        log.warn('upstream retry', {
          rid, model: requested, status: 502, attempt: netAttempt,
          wait_ms: wait, key: entry.id, err: e.message,
        });
        await sleep(wait);
        continue;
      }
      RING.release(entry, { status: 502 });
      limiter.release(0);
      log.warn('upstream unreachable', { rid, err: e.message });
      return sendError(res, 502, 'upstream unreachable: ' + e.message,
        'upstream_error');
    }

    const status = upRes.statusCode;
    const retriable = status === 401 || status === 403 || status === 429;
    if (retriable && attempt < maxRetries) {
      const wait = retryAfterMs(upRes) ??
        Math.min((RETRY.backoff_ms || 1000) * 2 ** attempt,
          RETRY.max_backoff_ms || 15000);
      upRes.resume();
      RING.release(entry, { status, retryAfterMs: wait });
      attempt += 1;
      log.warn('upstream retry', {
        rid, model: requested, status, attempt, wait_ms: wait,
        key: entry.id,
      });
      await sleep(wait);
      continue;
    }

    if (streaming) {
      relayStream(upRes, res, limiter, entry, waited, requested);
      return;
    }

    let out;
    try {
      out = await readAll(upRes);
    } catch (e) {
      RING.release(entry, { status: 502 });
      if (netAttempt < maxNetRetries) {
        netAttempt += 1;
        log.warn('upstream retry', {
          rid, model: requested, status: 502, attempt: netAttempt,
          wait_ms: 0, key: entry.id, err: 'read: ' + e.message,
        });
        continue;
      }
      limiter.release(0);
      return sendError(res, 502, 'upstream read failed: ' + e.message,
        'upstream_error');
    }
    RING.release(entry, { status });
    let tokens = 0;
    try {
      tokens = usageTokens(JSON.parse(out.toString('utf8')));
    } catch {
      tokens = estimateTokens(out.toString('utf8'));
    }
    limiter.release(tokens || estimateTokens(raw));
    res.writeHead(status, {
      'content-type': upRes.headers['content-type'] || 'application/json',
      'x-ratelimit-queue-ms': String(waited | 0),
      'x-ratelimit-model': requested,
    });
    res.end(out);
    return;
  }
}

// ---------- transparent proxy ----------
async function proxy(method, req, res, pathname) {
  const raw = method === 'GET' || method === 'HEAD'
    ? '' : await readBody(req);
  const entry = RING.acquire();
  try {
    const headers = getUpstreamHeaders(entry ? entry.key : null, req.headers);
    const { up } = await callUpstream(method, pathname, headers,
      raw || undefined);
    const out = await readAll(up);
    if (entry) RING.release(entry, { status: up.statusCode });
    res.writeHead(up.statusCode, {
      'content-type': up.headers['content-type'] || 'application/json',
    });
    res.end(out);
  } catch (e) {
    if (entry) RING.release(entry, { status: 502 });
    sendError(res, 502, 'upstream unreachable: ' + e.message,
      'upstream_error');
  }
}

// ---------- server ----------
let nextRid = 1;

const server = http.createServer(async (req, res) => {
  const rid = 'r' + (nextRid++);
  const started = Date.now();
  res.on('finish', () => {
    log.info('request', {
      rid,
      method: req.method,
      path: req.url,
      status: res.statusCode,
      ms: Date.now() - started,
    });
  });

  let p;
  let query;
  try {
    const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    p = u.pathname.replace(/\/+$/, '') || '/';
    query = u.searchParams;
  } catch {
    return sendError(res, 400, 'bad url', 'bad_request');
  }

  try {
    if (p === '/health' || p === '/health/liveliness') {
      return sendJSON(res, 200, {
        ok: true,
        ready: RING.healthyCount() > 0,
        uptime_s: Math.round(process.uptime()),
        upstream: UPSTREAM,
        models: [...limiters.keys()].filter((k) => k !== '*'),
        keys: RING.size(),
        keys_healthy: RING.healthyCount(),
        default: CFG.default,
      });
    }
    if (p === '/stats') {
      const out = {};
      for (const [k, l] of limiters) out[k] = l.stats();
      return sendJSON(res, 200, {
        uptime_s: Math.round(process.uptime()),
        limiters: out,
        keys: RING.stats(),
      });
    }
    if (req.method === 'POST' &&
      (p === '/chat/completions' || p === '/v1/chat/completions')) {
      return handleChat(req, res, rid);
    }
    if (req.method === 'GET' &&
      (p === '/model/info' || p === '/v1/model/info')) {
      const byId = query.get('litellm_model_id');
      const info = modelInfo(byId);
      if (byId && !info.data.length) {
        return sendError(res, 400,
          `Model id = ${byId} not found on litellm proxy`,
          'not_found_error', 'MODEL_ID_NOT_FOUND');
      }
      return sendJSON(res, 200, info);
    }
    if (req.method === 'GET' && (p === '/v1/models' || p === '/models')) {
      return proxy('GET', req, res, '/models');
    }
    return proxy(req.method, req, res, req.url);
  } catch (e) {
    log.error('handler failed', { rid, err: e.stack || String(e) });
    if (!res.headersSent) {
      sendError(res, 500, e.message, 'limiter_error');
    }
  }
});

// ---------- lifecycle ----------
if (!KEYS.length) {
  log.error('OPENROUTER_API_KEY missing', {
    env_file: ENV_FILE,
    hint: 'set it in .env or the environment',
  });
} else {
  log.info('auth', {
    keys: KEYS.length,
    source: envSource('OPENROUTER_API_KEY'),
    env_file: ENV_FILE,
  });
}

function shutdown(signal) {
  log.info('shutdown', { signal });
  server.close(() => {
    log.info('shutdown complete');
    process.exit(0);
  });
  if (server.closeAllConnections) server.closeAllConnections();
  setTimeout(() => process.exit(0), 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => {
  log.error('unhandledRejection', { err: String(e) });
});
process.on('uncaughtException', (e) => {
  log.error('uncaughtException', { err: e.stack || String(e) });
});

server.listen(PORT, HOST, () => {
  log.info('listening', {
    host: HOST, port: PORT, upstream: UPSTREAM, config: CFG_FILE,
  });
  log.info('models', {
    names: [...limiters.keys()].filter((k) => k !== '*'),
  });
});
