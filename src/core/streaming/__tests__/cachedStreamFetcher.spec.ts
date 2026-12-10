import { CachedStreamFetcher } from '@/src/core/streaming/cachedStreamFetcher';
import { expect, it, vi } from 'vitest';

const SOURCE = Uint8Array.from(
  { length: 3 * 4096 + 123 },
  (_, index) => (index * 31) % 251
);

/** Serves SOURCE in 4096 byte chunks, recording each request's signal. */
function serving() {
  const signals: AbortSignal[] = [];
  const fetchSource: typeof fetch = async (_input, init) => {
    signals.push(init!.signal!);
    let offset = 0;
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset === SOURCE.length) {
            controller.close();
            return;
          }
          const end = Math.min(offset + 4096, SOURCE.length);
          controller.enqueue(SOURCE.slice(offset, end));
          offset = end;
        },
      })
    );
  };
  return { signals, fetchSource };
}

const bytesOf = async (stream: ReadableStream<Uint8Array>) =>
  new Uint8Array(await new Response(stream).arrayBuffer());

it('replays one download from its start to every stream', async () => {
  const { signals, fetchSource } = serving();
  const fetcher = new CachedStreamFetcher('https://example.test/data', {
    fetch: fetchSource,
  });
  await fetcher.connect();

  const reader = fetcher.getStream().getReader();
  const first = await reader.read();
  await reader.cancel();
  expect(first.value).toEqual(SOURCE.slice(0, 4096));

  await fetcher.connect();
  expect(await bytesOf(fetcher.getStream())).toEqual(SOURCE);
  expect(await bytesOf(fetcher.getStream())).toEqual(SOURCE);
  expect(new Uint8Array(await (await fetcher.blob()).arrayBuffer())).toEqual(
    SOURCE
  );
  expect(signals).toHaveLength(1);
});

it('releases its request once the download is read to its end', async () => {
  const { signals, fetchSource } = serving();
  const fetcher = new CachedStreamFetcher('https://example.test/data', {
    fetch: fetchSource,
  });
  await fetcher.connect();
  expect(signals[0].aborted).toBe(false);

  await fetcher.blob();

  expect(signals[0].aborted).toBe(true);
  expect(fetcher.connected).toBe(true);
  expect(await bytesOf(fetcher.getStream())).toEqual(SOURCE);
});

it('aborts its request and ends its streams when closed', async () => {
  const { signals, fetchSource } = serving();
  const fetcher = new CachedStreamFetcher('https://example.test/data', {
    fetch: fetchSource,
  });
  await fetcher.connect();

  fetcher.close();

  expect(signals[0].aborted).toBe(true);
  expect(fetcher.connected).toBe(false);
  expect(await bytesOf(fetcher.getStream())).toEqual(new Uint8Array());
});

it.each([404, 500])(
  'reports the HTTP status %i of a failed request',
  async (status) => {
    const fetcher = new CachedStreamFetcher('https://example.test/missing', {
      fetch: async () => new Response('gone', { status }),
    });
    await expect(fetcher.connect()).rejects.toThrow(
      `HTTP ${status} for https://example.test/missing`
    );
    expect(fetcher.connected).toBe(false);
  }
);

it('keeps the query and fragment of a failed URL out of its error', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const url = 'https://example.test/missing?sig=SECRET#t';
  const fetcher = new CachedStreamFetcher(url, {
    fetch: async () => new Response('denied', { status: 403 }),
  });

  await expect(fetcher.connect()).rejects.toThrow(
    /^HTTP 403 for https:\/\/example\.test\/missing$/
  );
  expect(warn).toHaveBeenCalledWith(`HTTP 403 for ${url}`);
  warn.mockRestore();
});

/** A fetch whose response arrives when `respond` is called. */
function delayed() {
  const { fetchSource } = serving();
  let respond: () => void = () => {};
  const fetchLater: typeof fetch = (input, init) =>
    new Promise<void>((resolve) => {
      respond = resolve;
    }).then(() => fetchSource(input, init));
  return { fetchLater, respond: () => respond() };
}

it('waits for a connection on its way before reading a stream', async () => {
  const { fetchLater, respond } = delayed();
  const fetcher = new CachedStreamFetcher('https://example.test/data', {
    fetch: fetchLater,
  });
  const connecting = fetcher.connect();
  expect(fetcher.connected).toBe(true);

  const bytes = bytesOf(fetcher.getStream());
  const blob = fetcher.blob();
  respond();
  await connecting;

  expect(await bytes).toEqual(SOURCE);
  expect(new Uint8Array(await (await blob).arrayBuffer())).toEqual(SOURCE);
});

it('errors a stream waiting on a connection that fails', async () => {
  let fail: () => void = () => {};
  const fetcher = new CachedStreamFetcher('https://example.test/missing', {
    fetch: () =>
      new Promise((resolve) => {
        fail = () => resolve(new Response('gone', { status: 404 }));
      }),
  });
  const connecting = fetcher.connect();
  const bytes = bytesOf(fetcher.getStream());
  fail();

  await expect(connecting).rejects.toThrow('HTTP 404');
  await expect(bytes).rejects.toThrow('HTTP 404');
});

it('ends a stream waiting on a connection that is closed', async () => {
  const { fetchLater, respond } = delayed();
  const fetcher = new CachedStreamFetcher('https://example.test/data', {
    fetch: fetchLater,
  });
  const connecting = fetcher.connect().catch(() => {});
  const bytes = bytesOf(fetcher.getStream());
  fetcher.close();
  respond();
  await connecting;

  expect(await bytes).toEqual(new Uint8Array());
});
