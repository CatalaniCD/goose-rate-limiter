'use strict';
/**
 * server.js — a small OpenAI-compatible rate limiter in front of OpenRouter.
 *
 *   goose  →  this server (127.0.0.1:4001)  →  https://openrouter.ai/api/v1
 *
 * Per-model: requests/minute, tokens/minute, max parallel requests, and a FIFO
 * queue that waits instead of failing.
 *
 * Routes:  POST /v1/chat/completions   (limited)
 *          GET  /v1/models             (proxied)
 *          GET  /health  ·  GET /stats (local)
 *          *                           (proxied, untouched)
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');
const { ModelLimiter } = require('./limiter');

const DIR = __dirname;

// ---------- .env ----------
const FROM_ENVFILE = new Set();
function loadEnv(file) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(m[1] in process.env)) { process.env[m[1]] = v; FROM_ENVFILE.add(m[1]); }
  }
}
loadEnv(path.join(DIR, '.env'));

// ---------- config ----------
const CFG = JSON.parse(fs.readFileSync(process.env.RATE_LIMITER_CONFIG || path.join(DIR, 'config.json'), 'utf8'));
const PORT = Number(process.env.PORT || CFG.listen.port || 4001);
const HOST = process.env.HOST || CFG.listen.host || '127.0.0.1';
const UPSTREAM = (process.env.OPENROUTER_BASE_URL || CFG.upstream.base_url).replace(/\/+$/, '');
const API_KEY = process.env[CFG.upstream.api_key_env || 'OPENROUTER_API_KEY'];
const REQUIRE_KEY = process.env.RATE_LIMITER_KEY || '';       // optional incoming-key check
const RETRY = CFG.retry || {};
const QUEUE = CFG.queue || {};

// ---------- limiters ----------
const limiters = new Map();
function limiterFor(key, cfg) {
  if (!limiters.has(key)) {
    const merged = Object.assign({}, CFG.default || {}, cfg || {},
      { window_ms: QUEUE.window_ms, max_queue_ms: QUEUE.max_queue_ms, max_queue: QUEUE.max_queue });
    limiters.set(key, new ModelLimiter(key, merged));
  }
  return limiters.get(key);
}
for (const [name, m] of Object.entries(CFG.models || {})) limiterFor(name, m);
limiterFor('*', CFG.default);

function resolveModel(requested) {
  const m = (CFG.models || {})[requested];
  if (m) return { limiter: limiterFor(requested, m), upstreamModel: m.upstream_model || requested };
  return { limiter: limiters.get('*'), upstreamModel: requested };
}

// keep the queue moving as windows expire
setInterval(() => { for (const l of limiters.values()) if (l.queue.length) l.pump(); },
  QUEUE.poll_ms || 100).unref();

// ---------- helpers ----------
function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function estimateTokens(text) { return Math.max(1, Math.ceil((text || '').length / 4)); }

function upstreamHeaders(incoming) {
  const h = { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` };
  if (incoming['http-referer']) h['http-referer'] = incoming['http-referer'];
  if (incoming['x-title']) h['x-title'] = incoming['x-title'];
  return h;
}

/** one call to the upstream.  Resolves {status, headers, body|stream} */
function callUpstream(method, urlPath, headers, bodyStr) {
  return new Promise((resolve, reject) => {
    const u = new URL(UPSTREAM + urlPath);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { method, headers }, (up) => resolve({ up }));
    req.on('error', reject);
    if (bodyStr) req.write(bodyStr);
    req.end();
  });
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function retryAfterMs(up) {
  const ra = up.headers['retry-after'];
  if (!ra) return null;
  const n = Number(ra);
  if (!isNaN(n)) return n * 1000;
  const t = Date.parse(ra);
  return isNaN(t) ? null : Math.max(0, t - Date.now());
}

// ---------- the limited endpoint ----------
async function handleChat(req, res) {
  let raw;
  try { raw = await readBody(req); } catch { return sendJSON(res, 400, { error: 'bad body' }); }

  let payload;
  try { payload = JSON.parse(raw || '{}'); } catch { return sendJSON(res, 400, { error: 'invalid json' }); }

  const requested = payload.model;
  if (!requested) return sendJSON(res, 400, { error: 'model is required' });

  const { limiter, upstreamModel } = resolveModel(requested);
  payload.model = upstreamModel;
  const streaming = payload.stream === true;
  if (streaming && !payload.stream_options) payload.stream_options = { include_usage: true };
  const bodyStr = JSON.stringify(payload);

  const maxRetries = RETRY.upstream_429_retries ?? 2;
  let attempt = 0;

  while (true) {
    let waited;
    try { waited = await limiter.acquire(); }
    catch (e) {
      res.setHeader('retry-after', String(Math.ceil((limiter.maxWaitMs || 60000) / 1000)));
      return sendJSON(res, 429, {
        error: {
          message: `rate limiter: ${e.code} for model ${requested}`,
          type: 'rate_limit_error', code: e.code, model: requested,
        },
      });
    }

    let upRes;
    try { upRes = (await callUpstream('POST', '/chat/completions', upstreamHeaders(req.headers), bodyStr)).up; }
    catch (e) {
      limiter.release(0);
      return sendJSON(res, 502, { error: { message: 'upstream unreachable: ' + e.message, type: 'upstream_error' } });
    }

    // upstream 429 → give the slot back, wait, retry
    if (upRes.statusCode === 429 && attempt < maxRetries) {
      const wait = retryAfterMs(upRes) ?? Math.min((RETRY.backoff_ms || 1000) * 2 ** attempt, RETRY.max_backoff_ms || 15000);
      upRes.resume();
      limiter.release(0);
      attempt += 1;
      console.log(`[429] ${requested} upstream 429 → retry ${attempt}/${maxRetries} in ${wait} ms`);
      await sleep(wait);
      continue;
    }

    // ---------- streaming ----------
    if (streaming) {
      res.writeHead(upRes.statusCode, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache', connection: 'keep-alive',
      });
      let chars = 0, usageTokens = 0, buf = '';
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
            if (j.usage && j.usage.total_tokens) usageTokens = j.usage.total_tokens;
          } catch { /* partial frame */ }
        }
      });
      upRes.on('end', () => {
        res.end();
        limiter.release(usageTokens || estimateTokens(raw + chars));
      });
      upRes.on('error', () => { try { res.end(); } catch {} limiter.release(0); });
      return;
    }

    // ---------- non-streaming ----------
    const chunks = [];
    for await (const c of upRes) chunks.push(c);
    const out = Buffer.concat(chunks);
    let tokens = 0;
    try {
      const j = JSON.parse(out.toString('utf8'));
      tokens = (j.usage && (j.usage.total_tokens || (j.usage.prompt_tokens || 0) + (j.usage.completion_tokens || 0))) || 0;
    } catch { tokens = estimateTokens(out.toString('utf8')); }

    limiter.release(tokens || estimateTokens(raw));

    // If we waited in the queue, tell the client how long.
    res.writeHead(upRes.statusCode, Object.assign(
      { 'content-type': upRes.headers['content-type'] || 'application/json' },
      { 'x-ratelimit-queue-ms': String(waited | 0), 'x-ratelimit-model': requested }));
    res.end(out);
    return;
  }
}

// ---------- transparent proxy ----------
async function proxy(method, req, res, pathname) {
  const raw = method === 'GET' || method === 'HEAD' ? '' : await readBody(req);
  try {
    const { up } = await callUpstream(method, pathname, upstreamHeaders(req.headers), raw || undefined);
    const chunks = [];
    for await (const c of up) chunks.push(c);
    const out = Buffer.concat(chunks);
    res.writeHead(up.statusCode, { 'content-type': up.headers['content-type'] || 'application/json' });
    res.end(out);
  } catch (e) {
    sendJSON(res, 502, { error: { message: 'upstream unreachable: ' + e.message, type: 'upstream_error' } });
  }
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const p = u.pathname.replace(/\/+$/, '') || '/';

  if (REQUIRE_KEY) {
    const got = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (got !== REQUIRE_KEY) return sendJSON(res, 401, { error: { message: 'unauthorized', type: 'auth_error' } });
  }

  try {
    if (p === '/health' || p === '/health/liveliness') {
      return sendJSON(res, 200, {
        ok: true, uptime_s: Math.round(process.uptime()), upstream: UPSTREAM,
        models: [...limiters.keys()].filter((k) => k !== '*'),
        default: CFG.default,
      });
    }
    if (p === '/stats') {
      const out = {};
      for (const [k, l] of limiters) out[k] = l.stats();
      return sendJSON(res, 200, { uptime_s: Math.round(process.uptime()), limiters: out });
    }
    if (req.method === 'POST' && p === '/chat/completions') return handleChat(req, res);
    if (req.method === 'POST' && (p === '/v1/chat/completions')) return handleChat(req, res);
    if (req.method === 'GET' && (p === '/v1/models' || p === '/models')) return proxy('GET', req, res, '/models');
    return proxy(req.method, req, res, req.url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendJSON(res, 500, { error: { message: e.message, type: 'limiter_error' } });
  }
});

const API_KEY_ENV = CFG.upstream.api_key_env || 'OPENROUTER_API_KEY';
if (!API_KEY) {
  console.error(`${API_KEY_ENV} is not set (env or .env).  Starting anyway — calls will fail 401 upstream.`);
} else {
  const source = FROM_ENVFILE.has(API_KEY_ENV) ? '.env' : 'process.env';
  console.log(`[auth] ${API_KEY_ENV} loaded from ${source} (${API_KEY.length} chars, ${API_KEY.slice(0, 6)}…)`);
}
server.listen(PORT, HOST, () => {
  console.log(`goose-rate-limiter listening on http://${HOST}:${PORT} → ${UPSTREAM}`);
  console.log(`models: ${[...limiters.keys()].filter((k) => k !== '*').join(', ') || '(default only)'}`);
});
