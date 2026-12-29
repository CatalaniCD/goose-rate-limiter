'use strict';
/**
 * env.js — the single place where `.env` is read.
 *
 *   require('./env');  // loads ./.env into process.env, once
 *   const key = process.env.OPENROUTER_API_KEY;
 *
 * Rules:
 *  - a variable already set in the real environment WINS over `.env`
 *    (same as dotenv); an empty string counts as "not set";
 *  - `export KEY=value`, `KEY="value"`, `KEY='value'` and `# comments`
 *    are fine;
 *  - never logs values; never writes them anywhere.
 *
 * File: `$RATE_LIMITER_ENV_FILE`, else `<repo>/.env`.
 */
const fs = require('fs');
const path = require('path');

const FROM_ENVFILE = new Set();          // names that came from the file

/**
 * Parse the text of a .env file into a plain object.
 * @param {string} src
 * @return {Object<string, string>}
 */
function parseEnv(src) {
  const out = {};
  for (const raw of src.split(/\r?\n/)) {
    const line = raw.replace(/^\s*export\s+/, '').trim();
    if (!line || line[0] === '#') continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let v = line.slice(eq + 1).trim();
    const quoted = (v[0] === '"' && v.length > 1 &&
        v[v.length - 1] === '"') ||
      (v[0] === "'" && v.length > 1 && v[v.length - 1] === "'");
    if (quoted) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');      // trailing comment, unquoted
    out[key] = v;
  }
  return out;
}

/**
 * Load a .env file into process.env without overriding real env vars.
 * @param {string} file
 * @return {boolean} true when the file was read
 */
function loadEnv(file) {
  if (!file || !fs.existsSync(file)) return false;
  let parsed;
  try {
    parsed = parseEnv(fs.readFileSync(file, 'utf8'));
  } catch {
    return false;
  }
  for (const [k, v] of Object.entries(parsed)) {
    if (k in process.env && process.env[k] !== '') continue;
    process.env[k] = v;
    FROM_ENVFILE.add(k);
  }
  return true;
}

const ENV_FILE = process.env.RATE_LIMITER_ENV_FILE ||
  path.join(__dirname, '.env');
loadEnv(ENV_FILE);

/**
 * @param {string} name
 * @param {string} [fallback]
 * @return {string} process.env[name], or the fallback when absent/empty
 */
function env(name, fallback) {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

/**
 * @param {string} name
 * @return {string} '.env' | 'process.env' | 'unset'
 */
function envSource(name) {
  if (process.env[name] === undefined || process.env[name] === '') {
    return 'unset';
  }
  return FROM_ENVFILE.has(name) ? '.env' : 'process.env';
}

module.exports = { ENV_FILE, FROM_ENVFILE, parseEnv, loadEnv, env, envSource };
