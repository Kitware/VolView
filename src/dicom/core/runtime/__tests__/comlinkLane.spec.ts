import { describe, expect, it } from 'vitest';
import { createComlinkLane } from '../comlinkLane';

class FakeWorker extends EventTarget {
  terminated = false;
  postMessage() {}
  terminate() {
    this.terminated = true;
  }
}

/** A lane whose jobs are the promises its runs settle with. */
function fakeLane() {
  const workers: FakeWorker[] = [];
  const lane = createComlinkLane<unknown, Promise<string>, string>(
    () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker as unknown as Worker;
    },
    'Test',
    (_remote, job) => job
  );
  return { lane, workers };
}

describe('createComlinkLane', () => {
  it('rejects the running job and drops its worker when that worker fails', async () => {
    const { lane, workers } = fakeLane();

    const running = lane.run(new Promise(() => {}));
    workers[0].dispatchEvent(new Event('error'));

    await expect(running).rejects.toThrow('Test worker failed');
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
});
