import * as Comlink from 'comlink';
import type { Lane } from './lanePool';

/** How long a lane keeps a worker that has no job. */
const IDLE_WORKER_MS = 60_000;

/** A worker stopped while running a job; a fresh worker may run it. */
export class WorkerFailure extends Error {}

/**
 * One Comlink worker, created on first use and stopped once it has waited
 * `idleMs` for a job, which hands back the memory its codecs grew. A worker
 * error rejects the running job and drops the worker, so the next job
 * starts a fresh one.
 */
export function createComlinkLane<Api, Job, Result>(
  createWorker: () => Worker,
  label: string,
  call: (remote: Comlink.Remote<Api>, job: Job) => Promise<Result>,
  idleMs = IDLE_WORKER_MS
): Lane<Job, Result> {
  let worker: { worker: Worker; remote: Comlink.Remote<Api> } | undefined;
  let rejectActive: ((reason: unknown) => void) | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(idle);
    if (!worker) return;
    worker.remote[Comlink.releaseProxy]();
    worker.worker.terminate();
    worker = undefined;
  };
  const reset = (reason: unknown) => {
    stop();
    rejectActive?.(reason);
  };
  const start = () => {
    const created = createWorker();
    // A terminated worker's queued event must not stop its successor.
    const fail = (reason: string) => () => {
      if (worker?.worker === created)
        reset(new WorkerFailure(`${label} ${reason}`));
    };
    created.addEventListener('error', fail('worker failed'));
    created.addEventListener('messageerror', fail('worker message failed'));
    worker = { worker: created, remote: Comlink.wrap<Api>(created) };
    return worker;
  };
  const run = async (job: Job) => {
    clearTimeout(idle);
    const failed = new Promise<never>((_, reject) => {
      rejectActive = reject;
    });
    try {
      const { remote } = worker ?? start();
      return await Promise.race([call(remote, job), failed]);
    } finally {
      rejectActive = undefined;
      if (worker) idle = setTimeout(stop, idleMs);
    }
  };
  return { run, reset };
}
