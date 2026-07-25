# Page Pulse

A production-grade URL audit service. POST a URL, get back status code,
response timing, and a set of on-page SEO signals (title, meta
description, H1s, word count, images missing alt text, canonical tag).

Built for the Digital Heroes SDE qualification task — Task A (this repo)
and Task B ([`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), the scale-up
design doc).

## Why it's built this way

The brief for Task A specifically asked for something built to run in
production, not to demo. Concretely, that meant:

- **Input validation + SSRF protection** — a "paste any URL" endpoint is a
  classic vector for hitting internal services (`http://169.254.169.254/`,
  `http://localhost:6379/`, etc). `src/validate.js` rejects non-http(s)
  schemes, private/loopback/link-local IP literals, and re-checks after
  DNS resolution to catch DNS-rebinding.
- **A hard timeout and a hard response-size cap** on the outbound fetch
  (`src/audit.js`), so one slow or huge target page can't tie up a
  worker indefinitely.
- **A concurrency limit independent of Express's request queue**
  (`src/concurrencyLimiter.js`) — caps how many outbound fetches are in
  flight at once, which is what actually protects both this service and
  the sites it's auditing under load.
- **A cache** (`src/cache.js`) so repeated audits of the same URL within
  a configurable window don't refetch.
- **Per-client rate limiting** (`src/rateLimiter.js`) so one caller can't
  starve everyone else.
- **Structured logs with a request ID on every line** (`pino-http`), so a
  single request can be traced end to end in production logs.
- **Structured, typed error responses** (`src/errors.js`) — every failure
  mode returns a consistent `{ error: { code, message } }` shape with the
  right HTTP status, and internal errors never leak stack traces to the
  client.

## Quickstart

```bash
npm install
npm start          # listens on :3000 by default
```

```bash
curl -X POST http://localhost:3000/audit \
  -H 'content-type: application/json' \
  -d '{"url":"https://example.com"}'
```

Run the test suite (28 tests, ~83% statement coverage):

```bash
npm test
```

Copy `.env.example` to `.env` to override any default (timeouts, cache
window, rate limit, etc).

## Deploying

Any Node 18+ host works. The fastest free options:

**Render**
1. Push this repo to GitHub.
2. New → Web Service → connect the repo.
3. Build command: `npm install`. Start command: `npm start`.
4. Deploy — Render gives you a public `https://*.onrender.com` URL.

**Railway** — similar flow: New Project → Deploy from GitHub → it
auto-detects `npm start`.

Either way, once deployed, hit `/health` to confirm it's up, then
`/audit` with a real URL.

## API contract

### `POST /audit`

Request body:

```json
{ "url": "https://example.com" }
```

Success response — `200 OK`:

```json
{
  "requestedUrl": "https://example.com/",
  "finalUrl": "https://example.com/",
  "redirected": false,
  "statusCode": 200,
  "ok": true,
  "contentType": "text/html; charset=utf-8",
  "responseTimeMs": 277,
  "bodyBytes": 579027,
  "truncated": false,
  "seo": {
    "title": "Example Domain",
    "titleLength": 14,
    "metaDescription": null,
    "metaDescriptionLength": 0,
    "canonical": null,
    "h1Count": 1,
    "h1": ["Example Domain"],
    "wordCount": 28,
    "imagesMissingAlt": 0
  },
  "cache": { "hit": false }
}
```

Error responses share one shape:

```json
{ "error": { "code": "VALIDATION_ERROR", "message": "..." } }
```

| HTTP status | `code`                 | When                                                |
|-------------|------------------------|------------------------------------------------------|
| 400         | `VALIDATION_ERROR`     | Missing/malformed/too-long URL, disallowed protocol  |
| 400         | `BLOCKED_TARGET`       | URL points at localhost/private/link-local/reserved IP |
| 429         | `RATE_LIMITED`         | Client exceeded its request quota (see headers below) |
| 502         | `UPSTREAM_UNREACHABLE` | Target host refused/reset the connection, DNS failed  |
| 503         | `AT_CAPACITY`          | Too many audits already queued behind the concurrency limit |
| 504         | `UPSTREAM_TIMEOUT`     | Target didn't respond within `FETCH_TIMEOUT_MS`       |

Every response — success or error — includes:
- `X-Request-Id` — correlates the response to a line in the server logs.
- `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` — per
  the configured window.

A `429` also sets `Retry-After` (seconds).

### `GET /health`

Liveness/readiness probe:

```json
{
  "status": "ok",
  "uptimeSeconds": 42,
  "cacheEntries": 3,
  "auditsInFlight": 0,
  "auditsQueued": 0
}
```

### `GET /`

Human-readable landing page (also carries the required Digital Heroes
credit line in the footer).

## Configuration

See `.env.example` for the full list. The two most relevant to how this
was scoped for the brief:

- `CACHE_TTL_MS` — the configurable cache window the task asked for
  (default 5 minutes).
- `MAX_CONCURRENT_AUDITS` — the concurrency limit (default 20).

## What I'd do differently at real production scale

This is covered in depth in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)
(Task B), but in short: the in-memory cache and rate limiter are correct
for a single instance and intentionally simple for this exercise — at
10k audits/day with multi-instance deployment they'd move to Redis so
state is shared across instances.

## Where I used AI, and what I changed

I used Claude to scaffold the initial project structure and boilerplate
(Express wiring, the SSRF IP-range checks, the Jest test harness) and to
draft the first pass of the architecture document. I changed the fetch
implementation to be dependency-injected specifically so the test suite
never depends on real network access or timing — that also meant
rewriting several tests that had assumed a mocking approach that doesn't
actually intercept Node's built-in `fetch`. I also tightened the
cache-eviction logic, added the DNS-rebinding check (resolving the
hostname and re-checking the IP, not just checking IP literals), and
reworded the architecture doc's tradeoffs section after checking it
against what I'd actually seen break in services like this.
