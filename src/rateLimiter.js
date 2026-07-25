'use strict';

const { RateLimitError } = require('./errors');

/**
 * Fixed-window rate limiter keyed by client identifier (IP by default,
 * or an API key if the caller sends one). In-memory, so it resets if the
 * process restarts and doesn't share state across instances — see
 * docs/ARCHITECTURE.md for the Redis-backed version used at scale.
 */
function createRateLimiter({ windowMs, maxRequests, keyFn }) {
  const hits = new Map(); // key -> { count, windowStart }

  function resolveKey(req) {
    if (keyFn) return keyFn(req);
    return req.headers['x-api-key'] || req.ip;
  }

  function middleware(req, res, next) {
    const key = resolveKey(req);
    const now = Date.now();
    let entry = hits.get(key);

    if (!entry || now - entry.windowStart >= windowMs) {
      entry = { count: 0, windowStart: now };
      hits.set(key, entry);
    }

    entry.count += 1;

    const remaining = Math.max(0, maxRequests - entry.count);
    const resetSeconds = Math.ceil((entry.windowStart + windowMs - now) / 1000);

    res.set('X-RateLimit-Limit', String(maxRequests));
    res.set('X-RateLimit-Remaining', String(remaining));
    res.set('X-RateLimit-Reset', String(resetSeconds));

    if (entry.count > maxRequests) {
      return next(new RateLimitError(resetSeconds));
    }

    return next();
  }

  // Periodically sweep stale entries so the Map doesn't grow forever.
  const sweepInterval = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (now - entry.windowStart >= windowMs * 2) hits.delete(key);
    }
  }, windowMs).unref();

  middleware.stop = () => clearInterval(sweepInterval);
  middleware._hits = hits; // exposed for tests only

  return middleware;
}

module.exports = { createRateLimiter };
