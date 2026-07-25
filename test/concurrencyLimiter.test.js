'use strict';

const { Semaphore } = require('../src/concurrencyLimiter');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('Semaphore', () => {
  test('never allows more than maxConcurrent tasks to run at once', async () => {
    const sem = new Semaphore(2);
    let concurrent = 0;
    let maxObserved = 0;

    const task = async () => {
      concurrent += 1;
      maxObserved = Math.max(maxObserved, concurrent);
      await delay(20);
      concurrent -= 1;
    };

    await Promise.all(Array.from({ length: 6 }, () => sem.run(task)));

    expect(maxObserved).toBeLessThanOrEqual(2);
  });

  test('releases the slot even if the task throws', async () => {
    const sem = new Semaphore(1);
    await expect(
      sem.run(async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    expect(sem.inFlight).toBe(0);
    // A subsequent task should still be able to run immediately.
    await expect(sem.run(async () => 'ok')).resolves.toBe('ok');
  });
});
