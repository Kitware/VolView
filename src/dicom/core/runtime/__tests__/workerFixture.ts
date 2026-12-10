import * as Comlink from 'comlink';

/** A worker that never answers; tests fail it by dispatching an error. */
export class FakeWorker extends EventTarget {
  terminated = false;
  postMessage() {}
  terminate() {
    this.terminated = true;
  }
}

/** A worker factory over FakeWorker, and every worker it has made. */
export function fakeWorkers() {
  const workers: FakeWorker[] = [];
  const createWorker = () => {
    const worker = new FakeWorker();
    workers.push(worker);
    return worker as unknown as Worker;
  };
  return { workers, createWorker };
}

/**
 * Workers that serve `api` across a message channel, which transfers what a
 * call hands over as a worker's would, and whether each was terminated.
 */
export function channelWorkers(api: object) {
  const workers: Array<{ terminated: boolean }> = [];
  const createWorker = () => {
    const { port1, port2 } = new MessageChannel();
    Comlink.expose(api, port2);
    const worker = { terminated: false };
    workers.push(worker);
    return Object.assign(port1, {
      terminate: () => {
        worker.terminated = true;
        port2.close();
      },
    }) as unknown as Worker;
  };
  return { workers, createWorker };
}
