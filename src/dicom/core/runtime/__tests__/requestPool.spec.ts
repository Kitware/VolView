import { createRequestPool } from '../requestPool';
import { describe, it, expect } from 'vitest';

/** A fetch that never answers and rejects once its request is aborted. */
const abortableFetch = (_input: RequestInfo | URL, init?: RequestInit) =>
  new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
  });

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A fetch that records each started URL and answers when told to. */
const manualFetch = () => {
  const started: string[] = [];
  const answers: Array<(response: Response) => void> = [];
  const fetchFn = (input: RequestInfo | URL) => {
    started.push(String(input));
    return new Promise<Response>((resolve) => answers.push(resolve));
  };
  return { started, answers, fetchFn };
};

describe('requestPool', () => {
  it('should not have more active requests than the pool size', async () => {
    const N = 4;
    let started = 0;
    const pool = createRequestPool(N, () => {
      started += 1;
      return new Promise<Response>(() => {});
    });
    for (let i = 0; i < 10; i++) {
      pool.fetch('http://localhost/url');
    }
    await flush();
    expect(started).to.equal(N);
  });

  it('should support removal of requests via an AbortController', async () => {
    const N = 4;
    const pool = createRequestPool(N, abortableFetch);
    const controllers: AbortController[] = [];
    const promises: Promise<Response>[] = [];

    for (let i = 0; i < 10; i++) {
      const controller = new AbortController();
      controllers.push(controller);
      promises.push(
        pool.fetch('http://localhost/url', { signal: controller.signal })
      );
    }

    controllers.forEach((controller) => {
      controller.abort('cancelled');
    });

    for (const p of promises) {
      await expect(p).rejects.toThrow('cancelled');
    }
  });

  it('settles queued requests immediately on cancellation or disposal', async () => {
    const fetchStarted = Promise.withResolvers<void>();
    const pool = createRequestPool(
      1,
      (_request, init) =>
        new Promise((_resolve, reject) => {
          fetchStarted.resolve();
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason),
            { once: true }
          );
        })
    );
    const first = pool.fetch('https://example.test/first');
    const firstRejected = expect(first).rejects.toMatchObject({
      name: 'AbortError',
    });
    await fetchStarted.promise;
    const cancellation = new AbortController();
    const second = pool.fetch('https://example.test/second', {
      signal: cancellation.signal,
    });
    const secondRejected = expect(second).rejects.toMatchObject({
      name: 'AbortError',
    });
    cancellation.abort();
    await secondRejected;
    pool.dispose();
    await firstRejected;
    await expect(
      pool.fetch('https://example.test/third')
    ).rejects.toMatchObject({ name: 'AbortError' });
  });

  it.each(['source', 'pool'])(
    'cancels the HTTP response body after headers through %s disposal',
    async (owner) => {
      const controller = new AbortController();
      const pool = createRequestPool(
        1,
        async (_request, init) =>
          new Response(
            new ReadableStream({
              start(stream) {
                init?.signal?.addEventListener(
                  'abort',
                  () => stream.error(init.signal?.reason),
                  { once: true }
                );
              },
            })
          )
      );
      const response = await pool.fetch('https://example.test/stream', {
        signal: controller.signal,
      });
      const pending = response.body!.getReader().read();
      const rejected = expect(pending).rejects.toMatchObject({
        name: 'AbortError',
      });
      if (owner === 'source') controller.abort();
      else pool.dispose();
      await rejected;
      pool.dispose();
    }
  );

  it('holds a slot until an aborted fetch settles, then cancels its body', async () => {
    const { started, answers, fetchFn } = manualFetch();
    const pool = createRequestPool(1, fetchFn);
    const controller = new AbortController();
    const first = pool.fetch('http://x/1', { signal: controller.signal });
    const second = pool.fetch('http://x/2');
    await flush();
    controller.abort('stop');
    await expect(first).rejects.toBe('stop');
    await flush();
    expect(started).toEqual(['http://x/1']);
    let cancelled = false;
    const body = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    answers[0](new Response(body));
    await flush();
    expect(cancelled).toBe(true);
    expect(started).toEqual(['http://x/1', 'http://x/2']);
    answers[1](new Response('ok'));
    expect(await (await second).text()).toBe('ok');
  });

  it('drops an aborted queued request and keeps FIFO order', async () => {
    const { started, answers, fetchFn } = manualFetch();
    const pool = createRequestPool(1, fetchFn);
    pool.fetch('http://x/1');
    const controller = new AbortController();
    const second = pool.fetch('http://x/2', { signal: controller.signal });
    pool.fetch('http://x/3');
    controller.abort('gone');
    await expect(second).rejects.toBe('gone');
    await flush();
    answers[0](new Response(''));
    await flush();
    expect(started).toEqual(['http://x/1', 'http://x/3']);
  });

  it('rejects without fetching when already aborted or disposed', async () => {
    let started = 0;
    const pool = createRequestPool(2, () => {
      started += 1;
      return new Promise<Response>(() => {});
    });
    await expect(
      pool.fetch('http://x/', { signal: AbortSignal.abort('pre') })
    ).rejects.toBe('pre');
    pool.dispose('bye');
    await expect(pool.fetch('http://x/')).rejects.toBe('bye');
    await expect(
      pool.fetch('http://x/', { signal: AbortSignal.abort('pre') })
    ).rejects.toBe('bye');
    expect(started).toBe(0);
  });

  it('honors a Request signal and propagates fetch errors', async () => {
    const pool = createRequestPool(1, async () => {
      throw new TypeError('network');
    });
    await expect(pool.fetch('http://x/')).rejects.toThrow('network');
    const controller = new AbortController();
    const request = new Request('http://x/', { signal: controller.signal });
    controller.abort('request');
    await expect(pool.fetch(request)).rejects.toBe('request');
  });
});
