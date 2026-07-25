'use strict';

const { createRateLimiter } = require('../src/rateLimiter');
const { RateLimitError } = require('../src/errors');

function makeReqRes(ip = '1.2.3.4') {
  const req = { headers: {}, ip };
  const res = { set: jest.fn() };
  return { req, res };
}

describe('createRateLimiter', () => {
  test('allows requests under the limit', () => {
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 3, keyFn: (r) => r.ip });
    const { req, res } = makeReqRes();
    const next = jest.fn();

    limiter(req, res, next);
    limiter(req, res, next);
    limiter(req, res, next);

    expect(next).toHaveBeenCalledTimes(3);
    expect(next.mock.calls.every((call) => call.length === 0)).toBe(true);
    limiter.stop();
  });

  test('blocks requests over the limit with a RateLimitError', () => {
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 2, keyFn: (r) => r.ip });
    const { req, res } = makeReqRes();
    const next = jest.fn();

    limiter(req, res, next);
    limiter(req, res, next);
    limiter(req, res, next); // 3rd call should be blocked

    expect(next).toHaveBeenCalledTimes(3);
    expect(next.mock.calls[2][0]).toBeInstanceOf(RateLimitError);
    limiter.stop();
  });

  test('tracks separate clients independently', () => {
    const limiter = createRateLimiter({ windowMs: 60_000, maxRequests: 1, keyFn: (r) => r.ip });
    const a = makeReqRes('1.1.1.1');
    const b = makeReqRes('2.2.2.2');
    const next = jest.fn();

    limiter(a.req, a.res, next);
    limiter(b.req, b.res, next);

    expect(next).toHaveBeenCalledTimes(2);
    expect(next.mock.calls[0].length).toBe(0);
    expect(next.mock.calls[1].length).toBe(0);
    limiter.stop();
  });

  test('resets the window after it elapses', () => {
    jest.useFakeTimers();
    const limiter = createRateLimiter({ windowMs: 1000, maxRequests: 1, keyFn: (r) => r.ip });
    const { req, res } = makeReqRes();
    const next = jest.fn();

    limiter(req, res, next);
    limiter(req, res, next); // blocked

    jest.advanceTimersByTime(1001);
    limiter(req, res, next); // allowed again in new window

    expect(next).toHaveBeenCalledTimes(3);
    expect(next.mock.calls[1][0]).toBeInstanceOf(RateLimitError);
    expect(next.mock.calls[2].length).toBe(0);

    limiter.stop();
    jest.useRealTimers();
  });
});
