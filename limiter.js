'use strict';
/**
 * limiter.js — one model's quota: requests per minute, tokens per minute,
 * max parallel requests, and a FIFO queue in front of them.
 *
 * Nothing here talks to the network. Pure state + promises.
 */

/** Rejection reason for a queued request that gave up. */
class QueueError extends Error {
  /**
   * @param {string} message
   * @param {string} code   QUEUE_TIMEOUT | QUEUE_FULL
   */
  constructor(message, code) {
    super(message);
    this.name = 'QueueError';
    this.code = code;
  }
}

class ModelLimiter {
  /**
   * @param {string} name  the model name Goose sends
   * @param {object} [cfg] rpm, tpm, max_parallel_requests, window_ms,
   *                       max_queue_ms, max_queue
   */
  constructor(name, cfg = {}) {
    this.name = name;
    this.rpm = cfg.rpm || 0;                    // 0 = unlimited
    this.tpm = cfg.tpm || 0;                    // 0 = unlimited
    this.maxParallel = cfg.max_parallel_requests || Infinity;
    this.windowMs = cfg.window_ms || 60000;
    this.maxWaitMs = cfg.max_queue_ms || 60000;
    this.maxQueue = cfg.max_queue || 200;

    this.reqStamps = [];        // [ts, ...]     starts inside the window
    this.tokenStamps = [];      // [{t, n}, ...] tokens inside the window
    this.active = 0;            // requests in flight
    this.queue = [];            // [{resolve, reject, timer}]
    this.pumpTimer = null;      // self-wakeup for the rpm / tpm window
    this.served = 0;
    this.rejected = 0;
    this.tokens = 0;            // lifetime
    this.waitedMs = 0;          // lifetime queue wait
  }

  /** Drop timestamps that fell out of the rolling window. */
  prune(now) {
    const cut = now - this.windowMs;
    while (this.reqStamps.length && this.reqStamps[0] <= cut) {
      this.reqStamps.shift();
    }
    while (this.tokenStamps.length && this.tokenStamps[0].t <= cut) {
      this.tokenStamps.shift();
    }
  }

  /** @return {number} tokens counted inside the current window */
  tokensInWindow(now) {
    this.prune(now);
    let n = 0;
    for (const e of this.tokenStamps) n += e.n;
    return n;
  }

  /**
   * When would a new request be allowed, given only rpm / tpm?
   * @return {number} milliseconds to wait; 0 = now
   */
  blockedFor(now) {
    this.prune(now);
    let wait = 0;
    if (this.rpm && this.reqStamps.length >= this.rpm) {
      const oldest = this.reqStamps[this.reqStamps.length - this.rpm];
      wait = Math.max(wait, oldest + this.windowMs - now);
    }
    if (this.tpm) {
      let used = 0;
      for (const e of this.tokenStamps) used += e.n;
      if (used >= this.tpm) {
        for (const e of this.tokenStamps) {
          used -= e.n;
          if (used < this.tpm) {
            wait = Math.max(wait, e.t + this.windowMs - now);
            break;
          }
        }
      }
    }
    return Math.max(0, wait);
  }

  /** @return {boolean} may a request start right now? */
  allowed(now) {
    if (this.active >= this.maxParallel) return false;
    if (this.rpm && this.reqStamps.length >= this.rpm) return false;
    if (this.tpm && this.tokensInWindow(now) >= this.tpm) return false;
    return true;
  }

  /** Release as many queued requests as the limits allow. */
  pump() {
    const now = Date.now();
    this.prune(now);
    while (this.queue.length && this.allowed(now)) {
      const item = this.queue.shift();
      clearTimeout(item.timer);
      this.active += 1;
      this.reqStamps.push(now);
      this.served += 1;
      this.waitedMs += now - item.enqueuedAt;
      item.resolve(now - item.enqueuedAt);
    }
    if (!this.queue.length) this.cancelPump();
    else this.schedulePump();
  }

  cancelPump() {
    if (this.pumpTimer) {
      clearTimeout(this.pumpTimer);
      this.pumpTimer = null;
    }
  }

  /**
   * Wake up by ourselves when the only thing blocking the queue is the
   * rpm / tpm window (a release() wakes us when it is the in-flight cap).
   */
  schedulePump() {
    if (this.pumpTimer) return;
    const wait = this.blockedFor(Date.now()); // 0 = blocked by in-flight
    if (wait <= 0) return;                    // release() calls pump()
    this.pumpTimer = setTimeout(() => {
      this.pumpTimer = null;
      this.pump();
    }, wait + 5);
    if (this.pumpTimer.unref) this.pumpTimer.unref();
  }

  /**
   * Wait for a slot. Resolves with the ms waited; rejects with QueueError
   * after maxWaitMs or when the queue is full.
   * @return {Promise<number>}
   */
  acquire() {
    return new Promise((resolve, reject) => {
      if (this.queue.length >= this.maxQueue) {
        this.rejected += 1;
        reject(new QueueError('queue full', 'QUEUE_FULL'));
        return;
      }
      const item = { resolve, reject, enqueuedAt: Date.now(), timer: null };
      item.timer = setTimeout(() => {
        const i = this.queue.indexOf(item);
        if (i >= 0) this.queue.splice(i, 1);
        this.rejected += 1;
        reject(new QueueError('queue timeout', 'QUEUE_TIMEOUT'));
      }, this.maxWaitMs);
      this.queue.push(item);
      this.pump();
    });
  }

  /** Count tokens against this minute's budget (ignores junk). */
  recordTokens(n) {
    if (!Number.isFinite(n) || n <= 0) return;
    this.tokenStamps.push({ t: Date.now(), n });
    this.tokens += n;
  }

  /** Free the slot and count the tokens the request consumed. */
  release(tokens) {
    this.recordTokens(tokens);
    this.active = Math.max(0, this.active - 1);
    this.pump();
  }

  /** @return {object} a snapshot for /stats */
  stats() {
    const now = Date.now();
    this.prune(now);
    return {
      name: this.name,
      rpm: this.rpm || 'unlimited',
      tpm: this.tpm || 'unlimited',
      max_parallel_requests: this.maxParallel === Infinity
        ? 'unlimited' : this.maxParallel,
      in_flight: this.active,
      queued: this.queue.length,
      used_last_minute: this.reqStamps.length,
      tokens_last_minute: this.tokensInWindow(now),
      blocked_for_ms: this.blockedFor(now),
      served: this.served,
      rejected: this.rejected,
      tokens_total: this.tokens,
      avg_wait_ms: this.served ? Math.round(this.waitedMs / this.served) : 0,
    };
  }
}

module.exports = { ModelLimiter, QueueError };
