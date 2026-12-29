'use strict';
/** test.js — node test.js   (no framework, no deps) */
const assert = require('assert');
const http = require('http');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { ModelLimiter } = require('./limiter');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

function ok(name) {
  results.push(['ok', name]);
  console.log('  ok  ' + name);
}

function fail(name, e) {
  results.push(['FAIL', name]);
  console.log('  FAIL ' + name + ' — ' + e.message);
}

function unitEnv() {
  // .env → process.env, real env wins, export/quotes/comments handled
  const { parseEnv, loadEnv, envSource } = require('./env');
  const p = parseEnv([
    '# a comment',
    'A="quoted value"',
    "B='single'",
    'export C=plain   # trailing comment',
    'NOT A KEY',
  ].join('\n'));
  assert.strictEqual(p.A, 'quoted value');
  assert.strictEqual(p.B, 'single');
  assert.strictEqual(p.C, 'plain');
  assert.deepStrictEqual(Object.keys(p).sort(), ['A', 'B', 'C']);

  const tmp = path.join(__dirname, '.env.test-tmp');
  fs.writeFileSync(tmp, 'ENV_TEST_FROM_FILE=yes\nENV_TEST_PRESET=file\n');
  process.env.ENV_TEST_PRESET = 'shell';
  delete process.env.ENV_TEST_FROM_FILE;
  try {
    loadEnv(tmp);
    assert.strictEqual(process.env.ENV_TEST_FROM_FILE, 'yes',
      '.env did not reach process.env');
    assert.strictEqual(process.env.ENV_TEST_PRESET, 'shell',
      'real env was overridden by .env');
    assert.strictEqual(envSource('ENV_TEST_FROM_FILE'), '.env');
    assert.strictEqual(envSource('ENV_TEST_PRESET'), 'process.env');
    assert.strictEqual(envSource('ENV_TEST_MISSING'), 'unset');
    ok('env.js → .env in process.env, real env wins, quotes parsed');
  } finally {
    delete process.env.ENV_TEST_FROM_FILE;
    delete process.env.ENV_TEST_PRESET;
    fs.unlinkSync(tmp);
  }
}

function unitKeyring() {
  // OPENROUTER_API_KEYS + OPENROUTER_API_KEY, spread evenly
  const { KeyRing, parseKeys } = require('./keyring');
  const keys = parseKeys({
    OPENROUTER_API_KEYS: 'k1, k2;k3',
    OPENROUTER_API_KEY: 'k4',
  });
  assert.deepStrictEqual(keys, ['k1', 'k2', 'k3', 'k4']);

  let now = 1000;
  const ring = new KeyRing(['a', 'b', 'c'], { now: () => now });
  const used = {};
  for (let i = 0; i < 9; i++) {
    const e = ring.acquire();
    used[e.id] = (used[e.id] || 0) + 1;
    ring.release(e, { status: 200 });
  }
  assert.deepStrictEqual(Object.values(used), [3, 3, 3],
    'uneven spread: ' + JSON.stringify(used));

  // a 429 cools that key down; it is skipped until the cooldown expires
  const bad = ring.acquire();
  ring.release(bad, { status: 429, retryAfterMs: 15000 });
  assert.strictEqual(ring.healthyCount(), 2);
  for (let i = 0; i < 6; i++) {
    const e = ring.acquire();
    assert.notStrictEqual(e.id, bad.id, 'cooled key was handed out');
    ring.release(e, { status: 200 });
  }
  now += 15000;
  assert.strictEqual(ring.healthyCount(), 3);
  ok('keyring → 3 keys used 3× each, 429 cools a key, round-robin');
}

function unitLogger() {
  const { redact } = require('./logger');
  assert.strictEqual(redact('sk-or-v1-abcdef123456'), 'sk-or-…');
  assert.strictEqual(redact({ authorization: 'Bearer x' }).authorization,
    '***');
  ok('logger → secrets redacted before they reach logs/limiter.log');
}

async function unitRpm() {
  const l = new ModelLimiter('t',
    { rpm: 2, window_ms: 1000, max_queue_ms: 15000 });
  const t0 = Date.now();
  for (let i = 0; i < 4; i++) {
    await l.acquire();
    l.release(0);
  }
  const dt = Date.now() - t0;
  assert(dt >= 900, `4 requests at rpm 2 should take >=1s, took ${dt}`);
  assert(dt < 15000, `too slow: ${dt}`);
  ok(`rpm 2 → 4 requests in ${dt} ms`);
}

async function unitConcurrency() {
  const l = new ModelLimiter('t',
    { max_parallel_requests: 1, max_queue_ms: 2000 });
  let peak = 0;
  let active = 0;
  const jobs = Array.from({ length: 4 }, async () => {
    await l.acquire();
    active++;
    peak = Math.max(peak, active);
    await sleep(30);
    active--;
    l.release(0);
  });
  await Promise.all(jobs);
  assert.strictEqual(peak, 1, `peak concurrency ${peak}`);
  ok('max_parallel_requests 1 → never 2 in flight');
}

async function unitTpm() {
  const l = new ModelLimiter('t',
    { tpm: 1000, window_ms: 1000, max_queue_ms: 15000 });
  await l.acquire();
  l.release(1000);                 // the 1000-token window is full
  const t0 = Date.now();
  await l.acquire();               // must wait for the window to roll
  l.release(10);
  const dt = Date.now() - t0;
  assert(dt >= 800, `tpm block should wait ~1s, waited ${dt}`);
  ok(`tpm 1000 → waits ${dt} ms once the window is full`);
}

async function unitQueueTimeout() {
  const l = new ModelLimiter('t',
    { max_parallel_requests: 1, max_queue_ms: 400, max_queue: 10 });
  await l.acquire();                            // hold the only slot
  await assert.rejects(l.acquire(),
    (e) => e.code === 'QUEUE_TIMEOUT');
  ok('queue timeout → QUEUE_TIMEOUT (→ HTTP 429)');
}

// -------------- end to end: mock upstream + the real server --------------
function mockUpstream(port) {
  return new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        let j = {};
        try { j = JSON.parse(body); } catch { /* empty body */ }
        if (j.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
          res.write('data: {"choices":[],"usage":{"total_tokens":77}}\n\n');
          res.write('data: [DONE]\n\n');
          return res.end();
        }
        const out = JSON.stringify({
          id: 'mock',
          model: j.model,
          choices: [{
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          }],
          usage: { prompt_tokens: 20, completion_tokens: 30,
            total_tokens: 50 },
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(out);
      });
    });
    s.listen(port, '127.0.0.1', () => resolve(s));
  });
}

function post(port, pathname, obj) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(obj);
    const headers = {
      'content-type': 'application/json',
      'authorization': 'Bearer test',
      'content-length': Buffer.byteLength(data),
    };
    const r = http.request({
      host: '127.0.0.1', port, path: pathname, method: 'POST', headers,
    }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers, body: b,
      }));
    });
    r.on('error', reject);
    r.write(data);
    r.end();
  });
}

function get(port, pathname) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    }).on('error', reject);
  });
}

async function e2e() {
  const MOCK = 4999;
  const PORT = 4099;
  const mock = await mockUpstream(MOCK);

  // a test config: 2 requests / 1000 ms, so 4 calls must take >= 1 s
  const cfg = {
    listen: { host: '127.0.0.1', port: PORT },
    upstream: {
      base_url: `http://127.0.0.1:${MOCK}`,
      api_key_env: 'OPENROUTER_API_KEY',
    },
    default: { rpm: 2, tpm: 0, max_parallel_requests: 2, window_ms: 1000 },
    models: {
      'test-model': {
        upstream_model: 'mock/model', rpm: 2, tpm: 0,
        max_parallel_requests: 2, window_ms: 1000,
        max_input_tokens: 32000, supports_vision: true,
      },
    },
    retry: { upstream_429_retries: 0 },
    queue: { poll_ms: 50, max_queue_ms: 20000, max_queue: 50,
      window_ms: 1000 },
  };
  const cfgFile = path.join(__dirname, 'test_config.json');
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));

  const child = spawn(process.execPath,
    [path.join(__dirname, 'server.js')], {
      env: Object.assign({}, process.env, {
        PORT: String(PORT),
        RATE_LIMITER_CONFIG: cfgFile,
        OPENROUTER_API_KEY: 'test-key',
        OPENROUTER_BASE_URL: `http://127.0.0.1:${MOCK}`,
        LOG_LEVEL: 'error',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  child.stdout.on('data', (d) => process.stdout.write('    [server] ' + d));
  child.stderr.on('data', (d) => {
    process.stderr.write('    [server:err] ' + d);
  });

  // wait for the child to listen (timers here can be 10x slow)
  let h = null;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    try {
      const r = await get(PORT, '/health');
      if (r.status === 200) { h = JSON.parse(r.body); break; }
    } catch { /* not up yet */ }
  }
  if (!h) {
    fail('e2e', new Error('server did not come up on ' + PORT));
    child.kill();
    mock.close();
    fs.unlinkSync(cfgFile);
    return;
  }

  try {
    assert(h.ok === true, 'health not ok');
    ok('/health → ok, models ' + JSON.stringify(h.models));

    // LiteLLM model discovery used by goose's litellm provider
    const mi = JSON.parse((await get(PORT, '/model/info')).body);
    assert(Array.isArray(mi.data) && mi.data.length === 1,
      '/model/info data: ' + JSON.stringify(mi));
    assert.strictEqual(mi.data[0].model_name, 'test-model');
    assert.strictEqual(mi.data[0].litellm_params.model, 'mock/model');
    assert.strictEqual(mi.data[0].model_info.max_input_tokens, 32000);
    assert.strictEqual(mi.data[0].model_info.supports_vision, true);
    assert(/^[0-9a-f]{64}$/.test(mi.data[0].model_info.id),
      'model_info.id should be a sha256 hex id');
    const mid = mi.data[0].model_info.id;
    const one = JSON.parse(
      (await get(PORT, '/model/info?litellm_model_id=' + mid)).body);
    assert.strictEqual(one.data.length, 1, 'litellm_model_id filter');
    const miss = await get(PORT, '/model/info?litellm_model_id=nope');
    assert.strictEqual(miss.status, 400, 'unknown litellm_model_id → 400');
    ok('/model/info → LiteLLM model list (model_name, model_info, id)');

    // 4 concurrent calls with rpm 2 / 1 s
    const t0 = Date.now();
    const rs = await Promise.all([0, 1, 2, 3].map(() =>
      post(PORT, '/v1/chat/completions', {
        model: 'test-model',
        messages: [{ role: 'user', content: 'hi' }],
      })));
    const dt = Date.now() - t0;
    assert(rs.every((r) => r.status === 200),
      'not all 200: ' + rs.map((r) => r.status).join(','));
    assert(dt >= 900, `4 calls at rpm 2 should take >= 1 s, took ${dt}`);
    ok(`4 concurrent calls → all 200 in ${dt} ms (rpm 2 enforced)`);

    // the model name was rewritten for upstream; the limiter is per model
    const body = JSON.parse(rs[0].body);
    assert.strictEqual(body.model, 'mock/model');
    ok('model alias rewritten: test-model → mock/model');
    assert(rs[0].headers['x-ratelimit-queue-ms'] !== undefined,
      'queue header missing');
    ok('x-ratelimit-queue-ms header present: ' +
      rs[2].headers['x-ratelimit-queue-ms'] + ' ms');

    // stats
    const st = JSON.parse((await get(PORT, '/stats')).body);
    const lim = st.limiters['test-model'];
    assert.strictEqual(lim.served, 4, 'served ' + lim.served);
    assert.strictEqual(lim.tokens_total, 200,
      'lifetime tokens ' + lim.tokens_total);
    ok(`/stats → served 4, tokens ${lim.tokens_last_minute}, ` +
      `avg wait ${lim.avg_wait_ms} ms`);
    // unknown model → the * bucket, still limited, passed straight through
    const u = await post(PORT, '/v1/chat/completions',
      { model: 'some/other-model', messages: [] });
    assert.strictEqual(u.status, 200);
    ok('unknown model → default (*) bucket, passed through');

    // streaming
    const before = JSON.parse((await get(PORT, '/stats')).body)
      .limiters['test-model'].tokens_total;
    const s = await post(PORT, '/v1/chat/completions',
      { model: 'test-model', stream: true, messages: [] });
    assert(s.status === 200 && s.body.includes('data: [DONE]'),
      'stream did not pass');
    ok('stream=true → SSE relayed, [DONE] seen');

    const st2 = JSON.parse((await get(PORT, '/stats')).body);
    const delta = st2.limiters['test-model'].tokens_total - before;
    assert.strictEqual(delta, 77, 'stream usage not counted: +' + delta);
    ok('stream usage counted from the SSE usage chunk: +77 tokens');
  } catch (e) {
    fail('e2e', e);
  } finally {
    child.kill();
    mock.close();
    fs.unlinkSync(cfgFile);
  }
}

(async () => {
  console.log('unit:');
  try { unitEnv(); } catch (e) { fail('env', e); }
  try { unitKeyring(); } catch (e) { fail('keyring', e); }
  try { unitLogger(); } catch (e) { fail('logger', e); }
  try { await unitRpm(); } catch (e) { fail('rpm', e); }
  try { await unitConcurrency(); } catch (e) { fail('concurrency', e); }
  try { await unitTpm(); } catch (e) { fail('tpm', e); }
  try { await unitQueueTimeout(); } catch (e) { fail('queue', e); }
  console.log('e2e:');
  await e2e();
  const bad = results.filter((r) => r[0] === 'FAIL').length;
  console.log(`\n${results.length - bad}/${results.length} passed`);
  process.exit(bad ? 1 : 0);
})();
