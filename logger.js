'use strict';
/**
 * logger.js — UTC-timestamped, levelled logging to `logs/limiter.log`
 * (next to this file) plus stdout/stderr.
 *
 *   log.info('request', { model: 'goose-worker', status: 200 });
 *   // {"ts":"2026-12-29T13:30:00.000Z","level":"info","msg":"request",
 *   //  "model":"goose-worker","status":200}
 *
 * Every line is JSON with `ts` (ISO-8601 UTC) and `level`.
 * Secrets (`sk-or-…`) are redacted before they can reach the file.
 */
const fs = require('fs');
const path = require('path');

const LOG_DIR = process.env.RATE_LIMITER_LOG_DIR ||
  path.join(__dirname, 'logs');
const LOG_FILE = process.env.RATE_LIMITER_LOG_FILE ||
  path.join(LOG_DIR, 'limiter.log');

const MAX_BYTES = Number(process.env.RATE_LIMITER_LOG_MAX_BYTES) ||
  5 * 1024 * 1024;
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const MIN_LEVEL = LEVELS[(process.env.LOG_LEVEL || 'info').toLowerCase()] ||
  LEVELS.info;
const SECRET_NAME = /^(authorization|api[_-]?key|openrouter_api_key)$/i;
const SECRET_VALUE = /\bsk-or-[\w-]+/g;

let writeCount = 0;

function ts() {
  return new Date().toISOString(); // UTC, ends with Z
}

function redact(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.replace(SECRET_VALUE, 'sk-or-…');
  }
  if (Array.isArray(value)) return value.map(redact);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SECRET_NAME.test(k) ? '***' : redact(v);
    }
    return out;
  }
  return value;
}

function rotateIfNeeded() {
  writeCount += 1;
  if (writeCount % 50) return;
  try {
    if (fs.statSync(LOG_FILE).size < MAX_BYTES) return;
    fs.renameSync(LOG_FILE, LOG_FILE + '.1');
  } catch { /* nothing to rotate */ }
}

function write(level, msg, fields) {
  if (LEVELS[level] < MIN_LEVEL) return;
  const entry = Object.assign({ ts: ts(), level, msg },
    fields ? redact(fields) : {});
  const line = JSON.stringify(entry);
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line + '\n');
    rotateIfNeeded();
  } catch { /* never let logging break the server */ }
  if (level === 'warn' || level === 'error') console.error(line);
  else console.log(line);
}

module.exports = {
  LOG_DIR,
  LOG_FILE,
  ts,
  redact,
  debug: (msg, f) => write('debug', msg, f),
  info: (msg, f) => write('info', msg, f),
  warn: (msg, f) => write('warn', msg, f),
  error: (msg, f) => write('error', msg, f),
};
