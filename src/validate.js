'use strict';

const dns = require('node:dns').promises;
const net = require('node:net');
const { ValidationError, BlockedTargetError } = require('./errors');

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * Returns true if the given IP literal is loopback, private, link-local,
 * or otherwise not something we want this server reaching out to on a
 * user's behalf (classic SSRF surface: "audit http://169.254.169.254/").
 */
function isDisallowedIp(ip) {
  const type = net.isIP(ip);
  if (type === 4) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 127) return true; // loopback
    if (a === 10) return true; // private
    if (a === 172 && b >= 16 && b <= 31) return true; // private
    if (a === 192 && b === 168) return true; // private
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 0) return true;
    return false;
  }
  if (type === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::1') return true; // loopback
    if (lower.startsWith('fe80')) return true; // link-local
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // unique local
    return false;
  }
  return false;
}

/**
 * Parses and validates a user-supplied URL string before we let any
 * network code near it.
 *
 * @param {string} rawUrl
 * @returns {URL}
 */
function parseAndValidateUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new ValidationError('"url" is required and must be a non-empty string');
  }
  if (rawUrl.length > 2048) {
    throw new ValidationError('"url" exceeds maximum length of 2048 characters');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ValidationError('"url" is not a valid absolute URL', { url: rawUrl });
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new ValidationError('Only http and https URLs are supported', {
      protocol: parsed.protocol,
    });
  }

  const hostname = parsed.hostname.toLowerCase();
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new BlockedTargetError('Requests to localhost are not permitted');
  }

  // If the hostname is itself an IP literal, check it synchronously.
  if (net.isIP(hostname) && isDisallowedIp(hostname)) {
    throw new BlockedTargetError('Requests to private or reserved IP ranges are not permitted');
  }

  return parsed;
}

/**
 * Resolves the hostname and rejects it if it points at a private/loopback
 * address. Catches the DNS-rebinding style SSRF where a public hostname
 * resolves to an internal IP. Call this in addition to
 * parseAndValidateUrl before actually fetching.
 */
async function assertResolvesToPublicIp(hostname) {
  if (net.isIP(hostname)) return; // already checked in parseAndValidateUrl
  let addresses;
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw new BlockedTargetError('Could not resolve hostname', { hostname });
  }
  const disallowed = addresses.find((a) => isDisallowedIp(a.address));
  if (disallowed) {
    throw new BlockedTargetError('Hostname resolves to a private or reserved IP range', {
      hostname,
    });
  }
}

module.exports = { parseAndValidateUrl, assertResolvesToPublicIp, isDisallowedIp };
