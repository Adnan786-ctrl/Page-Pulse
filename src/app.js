'use strict';

const express = require('express');
const { randomUUID } = require('node:crypto');
const pinoHttp = require('pino-http');

const config = require('./config');
const logger = require('./logger');
const { auditUrl } = require('./audit');
const { TtlCache } = require('./cache');
const { Semaphore } = require('./concurrencyLimiter');
const { createRateLimiter } = require('./rateLimiter');
const { parseAndValidateUrl, assertResolvesToPublicIp } = require('./validate');
const { AppError, CapacityError } = require('./errors');

/**
 * Builds a fresh Express app. Built as a factory (rather than a module-
 * level singleton) so tests can spin up isolated instances with their
 * own cache/limiter state.
 */
function createApp(overrides = {}) {
  const cache = overrides.cache || new TtlCache({
    ttlMs: config.cacheTtlMs,
    maxEntries: config.cacheMaxEntries,
  });
  const semaphore = overrides.semaphore || new Semaphore(config.maxConcurrentAudits);
  const fetchImpl = overrides.fetchImpl || fetch;

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', true); // so req.ip reflects X-Forwarded-For behind a proxy/load balancer

  // Request ID + structured request logging on every request.
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => req.headers['x-request-id'] || randomUUID(),
      customLogLevel: (req, res, err) => {
        if (err || res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
      },
    })
  );
  app.use((req, res, next) => {
    res.set('X-Request-Id', req.id);
    next();
  });

  app.use(express.json({ limit: '10kb' }));

  const rateLimit = createRateLimiter({
    windowMs: config.rateLimitWindowMs,
    maxRequests: config.rateLimitMaxRequests,
  });

  app.get('/', (req, res) => {
    res.type('html').send(`<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><title>Page Pulse</title></head>
  <body style="font-family: system-ui, sans-serif; max-width: 640px; margin: 3rem auto; line-height: 1.5;">
    <h1>Page Pulse</h1>
    <p>Production-grade URL audit service. POST a URL to <code>/audit</code> to get back
    status, timing, and on-page SEO signals.</p>
    <p>See <code>/health</code> for liveness and the README for the full API contract.</p>
    <footer style="margin-top: 4rem; padding-top: 1rem; border-top: 1px solid #ddd; font-size: 0.9rem;">
      Built for <a href="https://digitalheroesco.com">Digital Heroes Training Task</a>
    </footer>
  </body>
</html>`);
  });

  app.get('/health', (req, res) => {
    res.json({
      status: 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      cacheEntries: cache.size(),
      auditsInFlight: semaphore.inFlight,
      auditsQueued: semaphore.pending,
    });
  });

  app.post('/audit', rateLimit, async (req, res, next) => {
    try {
      const rawUrl = req.body?.url;
      const parsedUrl = parseAndValidateUrl(rawUrl);
      await assertResolvesToPublicIp(parsedUrl.hostname);

      const cacheKey = parsedUrl.toString();
      const cached = cache.get(cacheKey);
      if (cached) {
        req.log.info({ url: cacheKey, cacheHit: true }, 'audit served from cache');
        return res.json({ ...cached, cache: { hit: true } });
      }

      // Bound the queue so a burst doesn't pile up unboundedly behind
      // the semaphore — fail fast with 503 instead of degrading latency
      // for everyone.
      if (semaphore.pending >= config.maxConcurrentAudits * 5) {
        throw new CapacityError();
      }

      const result = await semaphore.run(() => auditUrl(parsedUrl, { fetchImpl }));
      cache.set(cacheKey, result);

      req.log.info(
        { url: cacheKey, statusCode: result.statusCode, responseTimeMs: result.responseTimeMs, cacheHit: false },
        'audit completed'
      );
      return res.json({ ...result, cache: { hit: false } });
    } catch (err) {
      return next(err);
    }
  });

  // 404 for anything unmatched.
  app.use((req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No such route' } });
  });

  // Centralized error handler — the only place that decides what error
  // shape goes back to the client. Never leaks stack traces or internal
  // messages for non-AppError failures.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof AppError) {
      if (req.log) req.log.warn({ err, code: err.code }, 'request failed');
      if (err.retryAfterSeconds) res.set('Retry-After', String(err.retryAfterSeconds));
      return res.status(err.statusCode).json(err.toJSON());
    }
    if (req.log) req.log.error({ err }, 'unhandled error');
    else logger.error({ err }, 'unhandled error');
    return res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong' } });
  });

  app.locals.cache = cache;
  app.locals.semaphore = semaphore;
  return app;
}

module.exports = { createApp };
