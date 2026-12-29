'use strict';
/**
 * keyring.js — one OpenRouter API key or many, with uniform distribution.
 *
 *   OPENROUTER_API_KEY   the standard single key
 *   OPENROUTER_API_KEYS  optional list, comma separated (k1,k2,k3)
 *
 * Every call takes the healthy key with the fewest in-flight requests
 * (ties broken round-robin), so load spreads evenly across keys. A key
 * that answers 401/403/429/5xx is put in cooldown and skipped until it
 * expires. Models are untouched: keys are a property of the upstream,
 * not of the model.
 */
const crypto = require('crypto');

const COOLDOWN_MS = {
  401: 60000,
  403: 60000,
  429: 15000,
  500: 5000,
  502: 5000,
  503: 5000,
};

/** Key ids are a short sha256 prefix — safe to log. */
function keyId(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex')
    .slice(0, 8);
}

/**
 * Collect keys from the environment: OPENROUTER_API_KEYS first, then the
 * standard OPENROUTER_API_KEY. Trimmed, de-duplicated, order preserved.
 * @param {object} [env] usually process.env
 * @return {string[]}
 */
function parseKeys(env) {
  const src = env || process.env;
  const out = [];
  for (const raw of [src.OPENROUTER_API_KEYS, src.OPENROUTER_API_KEY]) {
    for (const part of String(raw || '').split(/[,;\s]+/)) {
      const key = part.trim();
      if (key && !out.includes(key)) out.push(key);
    }
  }
  return out;
}

class KeyRing {
  /**
   * @param {string[]} keys
   * @param {{now?: function(): number}} [opts]
   */
  constructor(keys, opts) {
    const now = (opts && opts.now) || Date.now;
    this.now = now;
    this.entries = (keys || []).map((key, index) => ({
      key,
      index,
      id: keyId(key),
      inFlight: 0,
      requests: 0,
      failures: 0,
      cooldownUntil: 0,
      lastStatus: 0,
    }));
    this.cursor = 0;
  }

  /** @return {number} how many keys are configured */
  size() {
    return this.entries.length;
  }

  /** @return {number} how many keys are out of cooldown right now */
  healthyCount() {
    const now = this.now();
    return this.entries.filter((e) => e.cooldownUntil <= now).length;
  }

  /**
   * Pick the next key: fewest in-flight first, then round-robin.
   * @return {object|null} the entry, or null when no key is available
   */
  acquire() {
    const now = this.now();
    const healthy = this.entries.filter((e) => e.cooldownUntil <= now);
    if (!healthy.length) return null;
    const min = Math.min.apply(null, healthy.map((e) => e.inFlight));
    const best = healthy.filter((e) => e.inFlight === min);
    let chosen = best[0];
    for (const e of best) {
      if (e.index >= this.cursor) { chosen = e; break; }
    }
    this.cursor = (chosen.index + 1) % this.entries.length;
    chosen.inFlight += 1;
    chosen.requests += 1;
    return chosen;
  }

  /**
   * Return a key to the ring. A failure status cools the key down.
   * @param {object} entry from acquire()
   * @param {{status?: number, retryAfterMs?: number}} [outcome]
   */
  release(entry, outcome) {
    if (!entry) return;
    entry.inFlight = Math.max(0, entry.inFlight - 1);
    const status = outcome && outcome.status;
    if (!status || status < 400) return;
    entry.failures += 1;
    entry.lastStatus = status;
    const wait = (outcome && outcome.retryAfterMs) ||
      COOLDOWN_MS[status] || COOLDOWN_MS[500];
    entry.cooldownUntil = this.now() + wait;
  }

  /**
   * How long until the first cooled-down key is usable again.
   * @return {number} milliseconds (0 when a key is already healthy)
   */
  soonestCooldownMs() {
    const now = this.now();
    let min = Infinity;
    for (const e of this.entries) {
      min = Math.min(min, Math.max(0, e.cooldownUntil - now));
    }
    return min === Infinity ? 0 : min;
  }

  /** @return {object[]} per-key counters for /stats (never the key) */
  stats() {
    const now = this.now();
    return this.entries.map((e) => ({
      id: e.id,
      index: e.index,
      in_flight: e.inFlight,
      healthy: e.cooldownUntil <= now,
      cooldown_ms: Math.max(0, e.cooldownUntil - now),
      requests: e.requests,
      failures: e.failures,
      last_status: e.lastStatus,
    }));
  }
}

module.exports = { KeyRing, parseKeys, keyId };
