'use strict';

/**
 * Base class for all errors the API is willing to expose to clients.
 * Anything that isn't an AppError gets folded into a generic 500
 * by the error handler, so internals never leak.
 */
class AppError extends Error {
  constructor(message, { statusCode = 500, code = 'INTERNAL_ERROR', details } = {}) {
    super(message);
    this.name = this.constructor.name;
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    Error.captureStackTrace?.(this, this.constructor);
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details ? { details: this.details } : {}),
      },
    };
  }
}

class ValidationError extends AppError {
  constructor(message, details) {
    super(message, { statusCode: 400, code: 'VALIDATION_ERROR', details });
  }
}

class BlockedTargetError extends AppError {
  constructor(message, details) {
    super(message, { statusCode: 400, code: 'BLOCKED_TARGET', details });
  }
}

class UpstreamTimeoutError extends AppError {
  constructor(message = 'Target URL took too long to respond') {
    super(message, { statusCode: 504, code: 'UPSTREAM_TIMEOUT' });
  }
}

class UpstreamUnreachableError extends AppError {
  constructor(message, details) {
    super(message, { statusCode: 502, code: 'UPSTREAM_UNREACHABLE', details });
  }
}

class RateLimitError extends AppError {
  constructor(retryAfterSeconds) {
    super('Too many requests', {
      statusCode: 429,
      code: 'RATE_LIMITED',
      details: { retryAfterSeconds },
    });
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

class CapacityError extends AppError {
  constructor() {
    super('Server is at capacity, try again shortly', {
      statusCode: 503,
      code: 'AT_CAPACITY',
    });
  }
}

module.exports = {
  AppError,
  ValidationError,
  BlockedTargetError,
  UpstreamTimeoutError,
  UpstreamUnreachableError,
  RateLimitError,
  CapacityError,
};
