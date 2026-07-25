'use strict';

function intFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const config = {
  port: intFromEnv('PORT', 3000),

  // Outbound fetch behaviour
  fetchTimeoutMs: intFromEnv('FETCH_TIMEOUT_MS', 8000),
  maxResponseBytes: intFromEnv('MAX_RESPONSE_BYTES', 2 * 1024 * 1024), // 2MB

  // How many outbound audits we allow in flight at once, regardless of
  // how many HTTP requests are queued in front of Express.
  maxConcurrentAudits: intFromEnv('MAX_CONCURRENT_AUDITS', 20),

  // Cache: repeat audits of the same URL within this window are served
  // from cache instead of refetching. Configurable per the task brief.
  cacheTtlMs: intFromEnv('CACHE_TTL_MS', 5 * 60 * 1000), // 5 minutes
  cacheMaxEntries: intFromEnv('CACHE_MAX_ENTRIES', 1000),

  // Rate limiting: requests allowed per client (by IP or API key) per window.
  rateLimitWindowMs: intFromEnv('RATE_LIMIT_WINDOW_MS', 60 * 1000),
  rateLimitMaxRequests: intFromEnv('RATE_LIMIT_MAX_REQUESTS', 30),

  logLevel: process.env.LOG_LEVEL || 'info',
  nodeEnv: process.env.NODE_ENV || 'development',
};

module.exports = config;
