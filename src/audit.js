'use strict';

const { parse: parseHtml } = require('node-html-parser');
const config = require('./config');
const { UpstreamTimeoutError, UpstreamUnreachableError } = require('./errors');

/**
 * Fetches `url` with a hard timeout and a hard response-size cap, then
 * extracts a small set of SEO/health signals from the HTML.
 *
 * Deliberately does NOT follow the caller's redirect chain blindly:
 * fetch() with redirect: 'follow' (the default) is fine for same-origin
 * hops, but we cap the number of redirects via the `redirect` option's
 * built-in limit and record the final URL so callers can see if they
 * were redirected somewhere unexpected.
 */
async function auditUrl(
  targetUrl,
  {
    timeoutMs = config.fetchTimeoutMs,
    maxBytes = config.maxResponseBytes,
    fetchImpl = fetch,
  } = {}
) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = process.hrtime.bigint();

  let response;
  try {
    response = await fetchImpl(targetUrl.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'user-agent': 'PagePulse/1.0 (+https://digitalheroesco.com; automated page audit)',
        accept: 'text/html,application/xhtml+xml',
      },
    });
  } catch (err) {
    clearTimeout(timer);
    if (err.name === 'AbortError') {
      throw new UpstreamTimeoutError(`No response within ${timeoutMs}ms`);
    }
    throw new UpstreamUnreachableError('Could not reach target URL', { cause: err.message });
  }

  // Read the body ourselves, capped at maxBytes, rather than trusting
  // Content-Length (which can be absent or wrong).
  const reader = response.body?.getReader?.();
  let bodyText = '';
  let receivedBytes = 0;
  let truncated = false;

  if (reader) {
    const decoder = new TextDecoder();
    try {
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        receivedBytes += value.byteLength;
        if (receivedBytes > maxBytes) {
          truncated = true;
          const allowed = value.slice(0, Math.max(0, maxBytes - (receivedBytes - value.byteLength)));
          bodyText += decoder.decode(allowed, { stream: true });
          await reader.cancel();
          break;
        }
        bodyText += decoder.decode(value, { stream: true });
      }
    } finally {
      clearTimeout(timer);
    }
  } else {
    clearTimeout(timer);
    bodyText = await response.text();
  }

  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;

  const root = parseHtml(bodyText, { lowerCaseTagName: true });
  const title = root.querySelector('title')?.text?.trim() || null;
  const metaDescription =
    root.querySelector('meta[name="description"]')?.getAttribute('content')?.trim() || null;
  const canonical = root.querySelector('link[rel="canonical"]')?.getAttribute('href') || null;
  const h1s = root.querySelectorAll('h1').map((el) => el.text.trim());
  const imagesMissingAlt = root
    .querySelectorAll('img')
    .filter((img) => !img.getAttribute('alt')?.trim()).length;
  const wordCount = root.text.trim().split(/\s+/).filter(Boolean).length;

  return {
    requestedUrl: targetUrl.toString(),
    finalUrl: response.url || targetUrl.toString(),
    redirected: response.redirected,
    statusCode: response.status,
    ok: response.ok,
    contentType: response.headers.get('content-type'),
    responseTimeMs: Math.round(elapsedMs),
    bodyBytes: receivedBytes || Buffer.byteLength(bodyText),
    truncated,
    seo: {
      title,
      titleLength: title ? title.length : 0,
      metaDescription,
      metaDescriptionLength: metaDescription ? metaDescription.length : 0,
      canonical,
      h1Count: h1s.length,
      h1: h1s,
      wordCount,
      imagesMissingAlt,
    },
  };
}

module.exports = { auditUrl };
