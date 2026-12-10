import { describe, expect, it, vi } from 'vitest';
import {
  fromBlob,
  fromUrl,
  NetworkError,
  readBytes,
  readRetrying,
  retryMayHelp,
  type ByteRange,
  type ByteSource,
} from '../byteSource';
import { concatBytes } from '../../utils';

const readStream = async (stream: ReadableStream<Uint8Array>) => {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return concatBytes(parts);
    parts.push(value);
  }
};

const bytes = Uint8Array.from({ length: 1000 }, (_, index) => index % 251);
const expected = (range?: ByteRange) =>
  bytes.slice(range?.start ?? 0, range?.end ?? bytes.length);

type ServerOptions = {
  honorRange?: boolean;
  exposeContentRange?: boolean;
  status?: number;
  /** Moves the start of the range the server answers away from the one asked. */
  startShift?: number;
  contentRange?: string;
};

/** The span a server answers a Range header with, or undefined for the whole body. */
const answeredSpan = (
  range: string | null,
  { honorRange = true, startShift = 0 }: ServerOptions
) => {
  const match = range?.match(/^bytes=(\d+)-(\d*)$/);
  if (!honorRange || !match) return undefined;
  return {
    start: Number(match[1]) + startShift,
    end: match[2] ? Number(match[2]) + 1 : bytes.length,
  };
};

/** `bytes[start, end)` in 64-byte chunks, flagging `body` when canceled. */
const chunkedBody = (
  start: number,
  end: number,
  body: { canceled: boolean }
) => {
  let offset = start;
  return new ReadableStream<Uint8Array>({
    pull: (controller) => {
      if (offset >= end) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, Math.min(end, offset + 64)));
      offset += 64;
    },
    cancel: () => {
      body.canceled = true;
    },
  });
};

/** A fetch that serves `bytes` and records what it was asked. */
const server = (options: ServerOptions = {}) => {
  const { exposeContentRange = true, status, contentRange } = options;
  const requests: Array<string | null> = [];
  const caches: Array<RequestCache | undefined> = [];
  const signals: Array<AbortSignal | null | undefined> = [];
  const bodies: Array<{ canceled: boolean }> = [];
  const fetchFn: typeof fetch = async (_input, init = {}) => {
    const range = new Headers(init.headers).get('Range');
    requests.push(range);
    caches.push(init.cache);
    signals.push(init.signal);
    const span = answeredSpan(range, options);
    const { start, end } = span ?? { start: 0, end: bytes.length };
    const body = { canceled: false };
    bodies.push(body);
    const headers = new Headers({ 'content-length': String(end - start) });
    if (span && exposeContentRange)
      headers.set(
        'content-range',
        contentRange ?? `bytes ${start}-${end - 1}/${bytes.length}`
      );
    return new Response(chunkedBody(start, end, body), {
      status: status ?? (span ? 206 : 200),
      headers,
    });
  };
  return { fetch: fetchFn, requests, caches, bodies, signals };
};

const urlSource = (options?: ServerOptions) => {
  const http = server(options);
  return {
    http,
    source: fromUrl('https://example.test/a.dcm', { fetch: http.fetch }),
  };
};

const signal = () => new AbortController().signal;

describe('blob byte source', () => {
  it.each([
    undefined,
    { start: 10, end: 20 },
    { start: 990 },
    { start: 5, end: 5000 },
  ])('reads %j', async (range) => {
    const source = fromBlob(new Blob([bytes]));
    expect(await readStream(source.read(signal(), range))).toEqual(
      expected(
        range && {
          ...range,
          end: Math.min(range.end ?? bytes.length, bytes.length),
        }
      )
    );
  });

  it('hands a range with an end over whole and an open read in growing slices', async () => {
    const large = new Blob([new Uint8Array(500 * 1024)]);
    const chunkSizes = async (range?: ByteRange) => {
      const reader = fromBlob(large).read(signal(), range).getReader();
      const sizes: number[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return sizes;
        sizes.push(value.length);
      }
    };
    expect(await chunkSizes({ start: 1024, end: 401 * 1024 })).toEqual([
      400 * 1024,
    ]);
    expect(await chunkSizes()).toEqual([
      64 * 1024,
      128 * 1024,
      256 * 1024,
      52 * 1024,
    ]);
  });

  it('errors its stream once the signal aborts', async () => {
    const controller = new AbortController();
    const stream = fromBlob(new Blob([bytes])).read(controller.signal);
    controller.abort(new DOMException('stop', 'AbortError'));
    await expect(readStream(stream)).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});

describe('readBytes', () => {
  // A copy would briefly hold a whole Pixel Data value twice.
  it('returns a read that arrived in one chunk without copying it', async () => {
    const chunk = Uint8Array.from([1, 2, 3]);
    const source: ByteSource = {
      read: () =>
        new ReadableStream({
          start: (stream) => {
            stream.enqueue(chunk);
            stream.close();
          },
        }),
    };

    const read = await readBytes(source, signal());

    expect(read.buffer).toBe(chunk.buffer);
    expect(read).toEqual(chunk);
  });

  it('joins a read that arrived in several chunks', async () => {
    const source = fromBlob(new Blob([new Uint8Array(100 * 1024).fill(7)]));

    const read = await readBytes(source, signal());

    expect(read).toHaveLength(100 * 1024);
    expect(read.every((byte) => byte === 7)).toBe(true);
  });

  it('reads the rest of a source of known size in one slice', async () => {
    const blob = new Blob([new Uint8Array(500 * 1024)]);
    const blobSource = fromBlob(blob);
    const chunkSizes: number[] = [];
    const source: ByteSource = {
      size: blobSource.size,
      read: (abort, range) =>
        blobSource.read(abort, range).pipeThrough(
          new TransformStream({
            transform: (chunk, stream) => {
              chunkSizes.push(chunk.length);
              stream.enqueue(chunk);
            },
          })
        ),
    };

    const read = await readBytes(source, signal(), { start: 1024 });

    expect(chunkSizes).toEqual([blob.size - 1024]);
    expect(read.buffer.byteLength).toBe(blob.size - 1024);
  });

  const chunked = (chunks: number[][]): ByteSource => ({
    read: () =>
      new ReadableStream({
        start: (stream) => {
          chunks.forEach((chunk) => stream.enqueue(Uint8Array.from(chunk)));
          stream.close();
        },
      }),
  });

  it.each([
    ['exactly fills its range', [[1, 2], [3], [4, 5]], [1, 2, 3, 4, 5]],
    ['falls short of its range', [[1], [2, 3]], [1, 2, 3]],
    [
      'runs past its range',
      [
        [1, 2],
        [3, 4],
        [5, 6, 7],
      ],
      [1, 2, 3, 4, 5, 6, 7],
    ],
  ])(
    'joins a ranged read in several chunks that %s',
    async (_name, chunks, joined) => {
      const read = await readBytes(chunked(chunks), signal(), {
        start: 10,
        end: 15,
      });

      expect(Array.from(read)).toEqual(joined);
    }
  );
});

describe('URL byte source', () => {
  it('reads the whole resource without a Range header', async () => {
    const { http, source } = urlSource();
    expect(await readStream(source.read(signal()))).toEqual(bytes);
    expect(http.requests).toEqual([null]);
  });

  it.each([
    ['exposes Content-Range', { exposeContentRange: true }],
    ['hides Content-Range from CORS', { exposeContentRange: false }],
    ['ignores Range and answers 200', { honorRange: false }],
  ])('reads a range when the server %s', async (_name, options) => {
    const { http, source } = urlSource(options);

    const bounded = await readStream(
      source.read(signal(), { start: 100, end: 300 })
    );
    const open = await readStream(source.read(signal(), { start: 900 }));

    expect(bounded).toEqual(expected({ start: 100, end: 300 }));
    expect(open).toEqual(expected({ start: 900 }));
    expect(http.requests).toEqual(['bytes=100-299', 'bytes=900-']);
  });

  it.each([
    [true, 'honored'],
    [false, 'ignored'],
  ])(
    'reports a server that honors Range (%s) as %s, leaving the HTTP cache on',
    async (honorRange, support) => {
      const { http, source } = urlSource({ honorRange });
      expect(source.rangeSupport?.()).toBe('unknown');
      await readStream(source.read(signal()));
      expect(source.rangeSupport?.()).toBe('unknown');
      await readStream(source.read(signal(), { start: 10, end: 20 }));
      expect(source.rangeSupport?.()).toBe(support);
      expect(http.caches).toEqual([undefined, undefined]);
    }
  );

  // A whole file whose length equals a range past its first byte cannot exist.
  it('reads a 200 as long as a range past the first byte as that range', async () => {
    const { http, source } = urlSource({
      status: 200,
      exposeContentRange: false,
    });

    const read = await readStream(
      source.read(signal(), { start: 100, end: 300 })
    );

    expect(read).toEqual(expected({ start: 100, end: 300 }));
    expect(http.requests).toEqual(['bytes=100-299']);
    expect(source.rangeSupport?.()).toBe('unknown');
  });

  it('reads a 200 to a range from the first byte as the whole file', async () => {
    const { source } = urlSource({ honorRange: false });
    expect(
      await readStream(source.read(signal(), { start: 0, end: 300 }))
    ).toEqual(expected({ start: 0, end: 300 }));
    expect(source.rangeSupport?.()).toBe('ignored');
  });

  it('stops the ignored-Range body once the range is read', async () => {
    const { http, source } = urlSource({ honorRange: false });
    await readStream(source.read(signal(), { start: 0, end: 10 }));
    expect(http.bodies[0].canceled).toBe(true);
  });

  it('opens a fresh request for every read', async () => {
    const { http, source } = urlSource();
    await readStream(source.read(signal(), { start: 0, end: 4 }));
    await readStream(source.read(signal(), { start: 0, end: 4 }));
    expect(http.requests).toHaveLength(2);
  });

  it('reads a range from a 206 that starts before it', async () => {
    const { source } = urlSource({ startShift: -50 });
    expect(
      await readStream(source.read(signal(), { start: 100, end: 300 }))
    ).toEqual(expected({ start: 100, end: 300 }));
  });

  it.each([
    ['starts after the range asked', { startShift: 50 }, /starts too late/],
    [
      'carries an unreadable Content-Range',
      { contentRange: 'bytes 100-' },
      /Invalid content-range/,
    ],
  ])(
    'fails a 206 that %s, aborting its request',
    async (_name, options, message) => {
      const { http, source } = urlSource(options);
      await expect(
        readStream(source.read(signal(), { start: 100, end: 300 }))
      ).rejects.toThrow(message);
      expect(http.signals[0]?.aborted).toBe(true);
    }
  );

  it('aborts its request once the body is read to the end', async () => {
    const { http, source } = urlSource();
    await readStream(source.read(signal(), { start: 0, end: 10 }));
    expect(http.signals[0]?.aborted).toBe(true);
  });

  it.each([
    [401, /HTTP 401/],
    [404, /HTTP 404/],
    [500, /HTTP 500/],
    [416, /Range could not be satisfied/],
  ])('fails a %i response, carrying its status', async (status, message) => {
    const { http, source } = urlSource({ status });
    const read = readStream(source.read(signal(), { start: 0, end: 4 }));
    await expect(read).rejects.toThrow(message);
    await expect(read).rejects.toHaveProperty('status', status);
    expect(http.signals[0]?.aborted).toBe(true);
  });

  it('leaves the query and fragment out of an HTTP error, warning the full URL', async () => {
    const url = 'https://h/p/a.dcm?X-Amz-Signature=s#f';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const source = fromUrl(url, {
        fetch: async () => new Response(null, { status: 403 }),
      });
      const read = readStream(source.read(signal(), { start: 0, end: 4 }));
      await expect(read).rejects.toThrow(
        /^HTTP 403 for https:\/\/h\/p\/a\.dcm$/
      );
      expect(warn).toHaveBeenCalledWith(`HTTP 403 for ${url}`);
    } finally {
      warn.mockRestore();
    }
  });

  it('aborts its request when the body fails partway', async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    const failing: typeof fetch = async (_input, init = {}) => {
      signals.push(init.signal);
      return new Response(
        new ReadableStream({
          pull: () => Promise.reject(new Error('connection reset')),
        })
      );
    };
    const source = fromUrl('https://example.test/a.dcm', { fetch: failing });
    await expect(readStream(source.read(signal()))).rejects.toThrow(
      'connection reset'
    );
    expect(signals[0]?.aborted).toBe(true);
  });

  it('tags a failed fetch as a network error, keeping its message and cause', async () => {
    const refused = new TypeError('Failed to fetch');
    const source = fromUrl('https://example.test/a.dcm', {
      fetch: () => Promise.reject(refused),
    });
    const read = readStream(source.read(signal(), { start: 0, end: 4 }));
    await expect(read).rejects.toBeInstanceOf(NetworkError);
    await expect(read).rejects.toMatchObject({
      message: 'Failed to fetch',
      cause: refused,
    });
  });

  it('tags a body that breaks off as a network error', async () => {
    const source = fromUrl('https://example.test/a.dcm', {
      fetch: async () =>
        new Response(
          new ReadableStream({
            pull: () => Promise.reject(new TypeError('network error')),
          })
        ),
    });
    await expect(readStream(source.read(signal()))).rejects.toBeInstanceOf(
      NetworkError
    );
  });

  it('leaves an abort untagged', async () => {
    const controller = new AbortController();
    const source = fromUrl('https://example.test/a.dcm', {
      fetch: (_input, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('stop', 'AbortError'))
          )
        ),
    });
    const read = readStream(source.read(controller.signal));
    controller.abort(new DOMException('stop', 'AbortError'));
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
    await expect(read).rejects.not.toBeInstanceOf(NetworkError);
  });

  describe('on a host whose ranged requests fail in transit', () => {
    /** Serves `bytes`, rejecting ranged requests from `refuseFrom` on. */
    const refusingRange = ({
      refuseFrom = 0,
      plainStatus = 200,
      offline = false,
    } = {}) => {
      const http = server();
      let ranged = 0;
      const fetchFn: typeof fetch = async (input, init = {}) => {
        const range = new Headers(init.headers).get('Range');
        if (range !== null && (ranged++ >= refuseFrom || offline)) {
          http.requests.push(range);
          throw new TypeError('Failed to fetch');
        }
        if (range === null && offline) {
          http.requests.push(null);
          throw new TypeError('Failed to fetch');
        }
        if (range === null && plainStatus !== 200) {
          http.requests.push(null);
          return new Response(null, { status: plainStatus });
        }
        return http.fetch(input, init);
      };
      return {
        http,
        source: fromUrl('https://example.test/a.dcm', { fetch: fetchFn }),
      };
    };

    it('reads ranges from whole files once a plain request answers', async () => {
      const { http, source } = refusingRange();

      const first = await readStream(
        source.read(signal(), { start: 100, end: 300 })
      );
      const second = await readStream(
        source.read(signal(), { start: 500, end: 600 })
      );

      expect(first).toEqual(expected({ start: 100, end: 300 }));
      expect(second).toEqual(expected({ start: 500, end: 600 }));
      expect(http.requests).toEqual(['bytes=100-299', null, null]);
      expect(source.rangeSupport?.()).toBe('ignored');
    });

    it.each([
      ['fails too', { offline: true }],
      ['answers 403', { plainStatus: 403 }],
    ])(
      'fails with the ranged failure, asking without Range only once, when a plain request %s',
      async (_name, options) => {
        const { http, source } = refusingRange(options);
        const read = () =>
          readStream(source.read(signal(), { start: 100, end: 300 }));

        await expect(read()).rejects.toBeInstanceOf(NetworkError);
        await expect(read()).rejects.toBeInstanceOf(NetworkError);

        expect(http.requests).toEqual(['bytes=100-299', null, 'bytes=100-299']);
        expect(source.rangeSupport?.()).toBe('unknown');
      }
    );

    it('keeps asking with Range once a ranged request was honored', async () => {
      const { http, source } = refusingRange({ refuseFrom: 1 });

      await readStream(source.read(signal(), { start: 0, end: 10 }));
      await expect(
        readStream(source.read(signal(), { start: 100, end: 300 }))
      ).rejects.toBeInstanceOf(NetworkError);

      expect(http.requests).toEqual(['bytes=0-9', 'bytes=100-299']);
    });

    it('does not ask without Range after an HTTP error', async () => {
      const { http, source } = urlSource({ status: 503 });
      await expect(
        readStream(source.read(signal(), { start: 100, end: 300 }))
      ).rejects.toThrow(/HTTP 503/);
      expect(http.requests).toEqual(['bytes=100-299']);
    });
  });

  it('cancels the response body when the reader cancels', async () => {
    const { http, source } = urlSource();
    const reader = source.read(signal()).getReader();
    await reader.read();
    await reader.cancel();
    expect(http.bodies[0].canceled).toBe(true);
  });
});

describe('retryMayHelp', () => {
  it.each([
    [
      'a network error',
      new NetworkError(new TypeError('Failed to fetch')),
      true,
    ],
    ['a TypeError from code', new TypeError('x is not a function'), false],
    ['an abort', new DOMException('stop', 'AbortError'), false],
  ])('says %s may be fixed by asking again: %s', (_name, error, may) => {
    expect(retryMayHelp(error)).toBe(may);
  });
});

describe('readRetrying', () => {
  const offline = () => new NetworkError(new TypeError('Failed to fetch'));

  /** A read failing with each of `failures` in turn, then answering. */
  const failingWith = (...failures: Error[]) => {
    const attempts: number[] = [];
    const read = async (attempt: number) => {
      attempts.push(attempt);
      const failure = failures[attempt - 1];
      if (failure) throw failure;
      return 'answer';
    };
    return { attempts, read };
  };

  it('asks again after a pause while a failure may pass', async () => {
    const { attempts, read } = failingWith(offline(), offline());
    const delays: number[] = [];

    const answer = await readRetrying(read, {
      signal: signal(),
      retryDelay: (retry) => {
        delays.push(retry);
        return 0;
      },
    });

    expect(answer).toBe('answer');
    expect(attempts).toEqual([1, 2, 3]);
    expect(delays).toEqual([1, 2]);
  });

  it('rejects with the last failure once every attempt failed', async () => {
    const last = offline();
    const { attempts, read } = failingWith(offline(), offline(), last);

    await expect(
      readRetrying(read, { signal: signal(), retryDelay: () => 0 })
    ).rejects.toBe(last);
    expect(attempts).toEqual([1, 2, 3]);
  });

  it('rejects at once with a failure asking again would not fix', async () => {
    const failure = new Error('malformed');
    const { attempts, read } = failingWith(failure);

    await expect(
      readRetrying(read, { signal: signal(), retryDelay: () => 0 })
    ).rejects.toBe(failure);
    expect(attempts).toEqual([1]);
  });

  it('stops its pause with the reason the signal aborts with', async () => {
    const controller = new AbortController();
    const { attempts, read } = failingWith(offline());
    const reading = readRetrying(read, {
      signal: controller.signal,
      retryDelay: () => 60_000,
    });
    await vi.waitFor(() => expect(attempts).toEqual([1]));

    controller.abort(new Error('stopped'));

    await expect(reading).rejects.toThrow('stopped');
    expect(attempts).toEqual([1]);
  });
});
