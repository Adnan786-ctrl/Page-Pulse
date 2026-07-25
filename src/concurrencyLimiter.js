'use strict';

/**
 * Simple counting semaphore. We use this to cap how many *outbound*
 * audit fetches are in flight at once, independent of how many HTTP
 * requests Express has queued up. This is what protects the target
 * sites (and our own outbound bandwidth) from a burst of concurrent
 * audit requests.
 */
class Semaphore {
  constructor(maxConcurrent) {
    this.maxConcurrent = maxConcurrent;
    this.current = 0;
    this.queue = [];
  }

  get pending() {
    return this.queue.length;
  }

  get inFlight() {
    return this.current;
  }

  async acquire() {
    if (this.current < this.maxConcurrent) {
      this.current += 1;
      return;
    }
    await new Promise((resolve) => this.queue.push(resolve));
    this.current += 1;
  }

  release() {
    this.current -= 1;
    const next = this.queue.shift();
    if (next) next();
  }

  /**
   * Runs fn() under the semaphore, releasing automatically.
   */
  async run(fn) {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}

module.exports = { Semaphore };
