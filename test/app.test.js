'use strict';

const request = require('supertest');
const { createApp } = require('../src/app');

const SAMPLE_HTML = `<!doctype html>
<html>
  <head>
    <title>Example Domain — a totally normal test page</title>
    <meta name="description" content="This is a test page used for Page Pulse integration tests.">
    <link rel="canonical" href="https://example.com/">
  </head>
  <body>
    <h1>Welcome</h1>
    <img src="/hero.png">
    <img src="/logo.png" alt="Example logo">
    <p>Some body copy that gets counted toward the word count for this fixture page.</p>
  </body>
</html>`;

/** Builds a fetch-shaped mock that returns HTML for any URL. */
function mockFetchReturning(html, { status = 200, contentType = 'text/html', url } = {}) {
  return jest.fn(async (requestedUrl) => ({
    ok: status >= 200 && status < 300,
    status,
    url: url || requestedUrl,
    redirected: false,
    headers: { get: (name) => (name.toLowerCase() === 'content-type' ? contentType : null) },
    body: null, // forces the fallback response.text() path in audit.js
    text: async () => html,
  }));
}

function mockFetchRejecting(err) {
  return jest.fn(async () => {
    throw err;
  });
}

describe('POST /audit', () => {
  test('returns 400 for a missing url', async () => {
    const app = createApp({ fetchImpl: mockFetchReturning(SAMPLE_HTML) });
    const res = await request(app).post('/audit').send({});
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('returns 400 for a blocked (private) target', async () => {
    const app = createApp({ fetchImpl: mockFetchReturning(SAMPLE_HTML) });
    const res = await request(app).post('/audit').send({ url: 'http://127.0.0.1/' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BLOCKED_TARGET');
  });

  test('audits a reachable page and extracts SEO signals', async () => {
    const app = createApp({ fetchImpl: mockFetchReturning(SAMPLE_HTML) });
    const res = await request(app).post('/audit').send({ url: 'https://example.com/' });

    expect(res.status).toBe(200);
    expect(res.body.statusCode).toBe(200);
    expect(res.body.seo.title).toMatch(/Example Domain/);
    expect(res.body.seo.metaDescription).toMatch(/test page/);
    expect(res.body.seo.h1Count).toBe(1);
    expect(res.body.seo.imagesMissingAlt).toBe(1);
    expect(res.body.cache.hit).toBe(false);
  });

  test('serves a repeat audit from cache without a second fetch call', async () => {
    const fetchImpl = mockFetchReturning(SAMPLE_HTML);
    const app = createApp({ fetchImpl });

    const first = await request(app).post('/audit').send({ url: 'https://example.com/cached-page' });
    expect(first.status).toBe(200);
    expect(first.body.cache.hit).toBe(false);

    const second = await request(app).post('/audit').send({ url: 'https://example.com/cached-page' });
    expect(second.status).toBe(200);
    expect(second.body.cache.hit).toBe(true);
    expect(second.body.seo.title).toBe(first.body.seo.title);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test('returns 502 when the upstream is unreachable', async () => {
    const app = createApp({ fetchImpl: mockFetchRejecting(new Error('connection refused')) });
    // Uses a real, resolvable hostname so the request passes DNS/SSRF
    // checks and reaches the (mocked) fetch call, which is what we're
    // actually testing here.
    const res = await request(app).post('/audit').send({ url: 'https://example.com/unreachable-path' });
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe('UPSTREAM_UNREACHABLE');
  });

  test('returns 504 when the upstream times out', async () => {
    const fetchImpl = jest.fn((url, { signal }) => {
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const app = createApp({ fetchImpl });

    const res = await request(app)
      .post('/audit')
      .send({ url: 'https://example.com/slow-path' });

    expect(res.status).toBe(504);
    expect(res.body.error.code).toBe('UPSTREAM_TIMEOUT');
  }, 15000);

  test('enforces per-client rate limiting', async () => {
    process.env.RATE_LIMIT_MAX_REQUESTS = '2';
    jest.resetModules();
    const { createApp: createLimitedApp } = require('../src/app');
    const limitedApp = createLimitedApp({ fetchImpl: mockFetchReturning(SAMPLE_HTML) });

    const agent = request(limitedApp);
    await agent.post('/audit').send({ url: 'https://example.com/' });
    await agent.post('/audit').send({ url: 'https://example.com/' });
    const third = await agent.post('/audit').send({ url: 'https://example.com/' });

    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('RATE_LIMITED');

    delete process.env.RATE_LIMIT_MAX_REQUESTS;
    jest.resetModules();
  });
});

describe('GET /health', () => {
  test('reports ok status', async () => {
    const app = createApp({ fetchImpl: mockFetchReturning(SAMPLE_HTML) });
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });
});

describe('GET /', () => {
  test('serves the credit-line landing page', async () => {
    const app = createApp({ fetchImpl: mockFetchReturning(SAMPLE_HTML) });
    const res = await request(app).get('/');
    expect(res.status).toBe(200);
    expect(res.text).toMatch(/Digital Heroes Training Task/);
  });
});
