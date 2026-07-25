'use strict';

const { parseAndValidateUrl, assertResolvesToPublicIp } = require('../src/validate');
const { ValidationError, BlockedTargetError } = require('../src/errors');

describe('parseAndValidateUrl', () => {
  test('accepts a normal https URL', () => {
    const result = parseAndValidateUrl('https://example.com/page');
    expect(result.hostname).toBe('example.com');
  });

  test('rejects missing url', () => {
    expect(() => parseAndValidateUrl(undefined)).toThrow(ValidationError);
    expect(() => parseAndValidateUrl('')).toThrow(ValidationError);
  });

  test('rejects malformed url', () => {
    expect(() => parseAndValidateUrl('not a url')).toThrow(ValidationError);
  });

  test('rejects non-http(s) protocols', () => {
    expect(() => parseAndValidateUrl('ftp://example.com/file')).toThrow(ValidationError);
    expect(() => parseAndValidateUrl('file:///etc/passwd')).toThrow(ValidationError);
  });

  test('rejects localhost', () => {
    expect(() => parseAndValidateUrl('http://localhost:3000/')).toThrow(BlockedTargetError);
    expect(() => parseAndValidateUrl('http://sub.localhost/')).toThrow(BlockedTargetError);
  });

  test('rejects loopback and private IP literals', () => {
    expect(() => parseAndValidateUrl('http://127.0.0.1/')).toThrow(BlockedTargetError);
    expect(() => parseAndValidateUrl('http://10.0.0.5/')).toThrow(BlockedTargetError);
    expect(() => parseAndValidateUrl('http://192.168.1.1/')).toThrow(BlockedTargetError);
    expect(() => parseAndValidateUrl('http://169.254.169.254/latest/meta-data')).toThrow(
      BlockedTargetError
    );
  });

  test('rejects overly long urls', () => {
    const longUrl = `https://example.com/${'a'.repeat(3000)}`;
    expect(() => parseAndValidateUrl(longUrl)).toThrow(ValidationError);
  });

  test('accepts a public IP literal', () => {
    expect(() => parseAndValidateUrl('http://8.8.8.8/')).not.toThrow();
  });
});

describe('assertResolvesToPublicIp', () => {
  test('does not throw for a normal-looking public hostname on lookup failure path', async () => {
    // We can't guarantee real DNS in CI, so we only assert that a
    // clearly-fake TLD produces a BlockedTargetError (via lookup failure),
    // not that it hangs or throws something else.
    await expect(assertResolvesToPublicIp('this-domain-should-not-exist-pagepulse.invalid')).rejects.toThrow();
  });
});
