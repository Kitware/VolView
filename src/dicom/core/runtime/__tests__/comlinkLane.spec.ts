import { afterEach, describe, expect, it, vi } from 'vitest';
import { createComlinkLane, WorkerFailure } from '../comlinkLane';
import { fakeWorkers } from './workerFixture';

/** A lane whose jobs are the promises its runs settle with. */
function fakeLane(idleMs?: number) {
  const { workers, createWorker } = fakeWorkers();
  const lane = createComlinkLane<unknown, Promise<string>, string>(
    createWorker,
    'Test',
    (_remote, job) => job,
    idleMs
  );
  return { lane, workers };
}

describe('createComlinkLane', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects the running job and drops its worker when that worker fails', async () => {
    const { lane, workers } = fakeLane();

    const running = lane.run(new Promise(() => {}));
    workers[0].dispatchEvent(new Event('error'));

    await expect(running).rejects.toThrow('Test worker failed');
    await expect(running).rejects.toBeInstanceOf(WorkerFailure);
    expect(workers[0].terminated).toBe(true);
  });

  it('keeps the next worker when a worker it replaced reports an error', async () => {
    const { lane, workers } = fakeLane();
    const stopped = lane.run(new Promise(() => {}));
    const reason = new Error('aborted');
    lane.reset(reason);
    await expect(stopped).rejects.toBe(reason);

    const job = Promise.withResolvers<string>();
    const running = lane.run(job.promise);
    workers[0].dispatchEvent(new Event('error'));
    job.resolve('decoded');

    await expect(running).resolves.toBe('decoded');
    expect(workers.map(({ terminated }) => terminated)).toEqual([true, false]);
  });

  it('stops a worker once it has waited the idle time for a job', async () => {
    vi.useFakeTimers();
    const { lane, workers } = fakeLane(1000);

    await lane.run(Promise.resolve('decoded'));
    vi.advanceTimersByTime(999);
    const beforeIdle = workers.map(({ terminated }) => terminated);
    vi.advanceTimersByTime(1);
    const afterIdle = workers.map(({ terminated }) => terminated);
    await lane.run(Promise.resolve('decoded'));

    expect(beforeIdle).toEqual([false]);
    expect(afterIdle).toEqual([true]);
    expect(workers.map(({ terminated }) => terminated)).toEqual([true, false]);
  });

  it('keeps a worker while it runs, and waits the idle time again after', async () => {
    vi.useFakeTimers();
    const { lane, workers } = fakeLane(1000);
    await lane.run(Promise.resolve('decoded'));
    vi.advanceTimersByTime(999);

    const job = Promise.withResolvers<string>();
    const running = lane.run(job.promise);
    vi.advanceTimersByTime(5000);
    const whileRunning = workers[0].terminated;
    job.resolve('decoded');
    await running;
    vi.advanceTimersByTime(999);
    const beforeIdle = workers[0].terminated;
    vi.advanceTimersByTime(1);

    expect([whileRunning, beforeIdle]).toEqual([false, false]);
    expect(workers.map(({ terminated }) => terminated)).toEqual([true]);
  });
});
