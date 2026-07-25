'use strict';

const { TtlCache } = require('../src/cache');

describe('TtlCache', () => {
  test('returns undefined for missing keys', () => {
    const cache = new TtlCache({ ttlMs: 1000, maxEntries: 10 });
    expect(cache.get('missing')).toBeUndefined();
  });

  test('stores and retrieves a value within the TTL window', () => {
    const cache = new TtlCache({ ttlMs: 10_000, maxEntries: 10 });
    cache.set('a', { foo: 'bar' });
    expect(cache.get('a')).toEqual({ foo: 'bar' });
  });

  test('expires entries after the TTL window', () => {
    jest.useFakeTimers();
    const cache = new TtlCache({ ttlMs: 1000, maxEntries: 10 });
    cache.set('a', 'value');
    jest.advanceTimersByTime(1001);
    expect(cache.get('a')).toBeUndefined();
    jest.useRealTimers();
  });

  test('evicts the oldest entry once maxEntries is exceeded', () => {
    const cache = new TtlCache({ ttlMs: 10_000, maxEntries: 2 });
    cache.set('a', 1);
    cache.set('b', 2);
    cache.set('c', 3); // should evict 'a'
    expect(cache.get('a')).toBeUndefined();
    expect(cache.get('b')).toBe(2);
    expect(cache.get('c')).toBe(3);
  });
});
