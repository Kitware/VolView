import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDicomRuntime,
  type DicomRuntime,
} from '../../runtime/createDicomRuntime';
import type { CodecLane } from '../../runtime/codecDecoder';
import { hangingSource } from '@/tests/byteSourceFixtures';
import { loadedRange, type Volume } from '../allocateVolume';
import { fromBlob, fromUrl, type ByteSource } from '../../source/byteSource';
import {
  loadVolume,
  type LoadVolumeOptions,
  type VolumeUpdate,
} from '../loadVolume';
import {
  allocated,
  pixelSlice,
  slicePixels,
  sliceValues,
  valueDecoder,
} from './volumeFixture';
import {
  decodingFirstByte,
  decodingWith,
  singleDecoderTable,
  type WholeInstanceDecode,
} from '@/tests/dicomVolumeFixtures';
import { encapsulatedPixelData } from '@/tests/specs/syntheticDicom';
import { Tags } from '../../metadata/dicomTags';

const runtimes: DicomRuntime[] = [];
afterEach(() => runtimes.splice(0).forEach((runtime) => runtime.dispose()));

const runtimeWith = (decoder: WholeInstanceDecode, decodeConcurrency = 1) => {
  const runtime = createDicomRuntime({
    ...decodingWith(decoder),
    decodeConcurrency,
  });
  runtimes.push(runtime);
  return runtime;
};

/** Each failure as [slot, message, cause]. */
const errorsWithCause = (updates: VolumeUpdate[]) =>
  updates.flatMap((update) =>
    'error' in update
      ? [[update.slot, update.error.message, update.error.cause]]
      : []
  );

const loadAll = (
  volume: Volume,
  runtime: DicomRuntime,
  {
    readConcurrency = runtime.readConcurrency,
    ...options
  }: Pick<LoadVolumeOptions, 'focus' | 'retryDelay'> & {
    readConcurrency?: number;
  } = {}
) =>
  Array.fromAsync(
    loadVolume(volume, {
      runtime: { ...runtime, readConcurrency },
      signal: new AbortController().signal,
      ...options,
    })
  );

/** Slices whose sources report each read as it starts, in order. */
const recordedStack = (count: number, names: readonly string[] = []) => {
  const reads: number[] = [];
  const started: Array<() => void> = [];
  const readStarted = (wanted: number) =>
    new Promise<void>((resolve) => {
      if (reads.length >= wanted) resolve();
      else started.push(() => reads.length >= wanted && resolve());
    });
  const members = Array.from({ length: count }, (_, z) => {
    const instance = pixelSlice(z);
    const source: ByteSource = {
      name: names[z],
      read: (signal, range) => {
        reads.push(z);
        started.forEach((check) => check());
        return instance.source.read(signal, range);
      },
    };
    return { ...instance, source };
  });
  return { volume: allocated(members), reads, readStarted };
};

const stack = (count: number, names?: readonly string[]) =>
  recordedStack(count, names).volume;

/** Expects slice 1 of a 3 slice Uint16 stack failed with `message`, and only it. */
const expectMiddleSliceFailed = (
  volume: Volume,
  updates: VolumeUpdate[],
  message: unknown
) => {
  expect(volume.data).toBeInstanceOf(Uint16Array);
  expect(updates.find((update) => update.slot === 1)).toEqual({
    slot: 1,
    extent: [0, 3, 0, 3, 1, 1],
    error: expect.objectContaining({ message }),
  });
  expect(sliceValues(volume)).toEqual([0, undefined, 2]);
};

describe('loadVolume', () => {
  it('fills every slice, the middle first and then coarse to fine', async () => {
    const decoded: number[] = [];
    const { volume, reads } = recordedStack(5);

    const updates = await loadAll(volume, runtimeWith(valueDecoder(decoded)), {
      readConcurrency: 1,
    });

    expect(reads).toEqual([2, 0, 4, 1, 3]);
    expect(decoded).toEqual([2, 0, 4, 1, 3]);
    expect(updates.map((update) => update.slot)).toEqual(decoded);
    expect(updates[0]).toEqual({
      slot: 2,
      extent: [0, 3, 0, 3, 2, 2],
      range: [[2, 2]],
    });
    expect(sliceValues(volume)).toEqual([0, 1, 2, 3, 4]);
    expect(loadedRange(volume)).toEqual([[0, 4]]);
  });

  it('names the file of each failed slice and keeps loading the rest', async () => {
    const decode = valueDecoder();
    const corrupt = new Error('corrupt pixel data');
    const decoder: WholeInstanceDecode = async (request, signal) => {
      const image = await decode(request, signal);
      if (image.data[0] === 0) throw 4949048;
      if (image.data[0] === 1) throw corrupt;
      if (image.data[0] === 3) return { ...image, size: [2, 8, 1] as const };
      return image;
    };
    const volume = stack(5, [
      'slice-0.dcm',
      'https://example.test/slice-1.dcm',
    ]);

    const updates = await loadAll(volume, runtimeWith(decoder), {
      readConcurrency: 1,
    });

    expect(errorsWithCause(updates)).toEqual([
      [
        0,
        'File slice-0.dcm could not be decoded: the decoder failed without a message',
        4949048,
      ],
      [
        1,
        'File https://example.test/slice-1.dcm could not be decoded: corrupt pixel data',
        corrupt,
      ],
      [
        3,
        expect.stringMatching(/^File pixel-3 does not fit the volume/),
        undefined,
      ],
    ]);
    expect(sliceValues(volume)).toEqual([
      undefined,
      undefined,
      2,
      undefined,
      4,
    ]);
  });

  it('fails a whole instance of 250000 frames as one failure', async () => {
    const frames = 250_000;
    const volume = allocated([
      pixelSlice(0, {
        rows: '1',
        tags: { [Tags.Columns]: '1', [Tags.NumberOfFrames]: String(frames) },
      }),
    ]);

    const updates = await loadAll(
      volume,
      runtimeWith(() => {
        throw new Error('corrupt pixel data');
      })
    );

    expect(updates).toEqual([
      {
        slot: 0,
        extent: [0, 0, 0, 0, 0, frames - 1],
        error: expect.objectContaining({
          message: expect.stringMatching(/corrupt pixel data$/),
        }),
      },
    ]);
  });

  it('fails a slice decoded to an element type other than the volume holds', async () => {
    // Unlike the whole-instance fixture, returns the samples it makes as they are.
    const runtime = createDicomRuntime({
      decodeConcurrency: 1,
      decoders: () =>
        singleDecoderTable({
          name: 'Float decoder',
          plan: () => [
            {
              firstFrame: 0,
              frames: 1,
              decode: (bytes) => {
                const { value, ...pixels } = slicePixels(bytes);
                return value === 1
                  ? { ...pixels, data: new Float32Array(16).fill(1) }
                  : pixels;
              },
            },
          ],
        }),
    });
    runtimes.push(runtime);
    const volume = stack(3);

    const updates = await loadAll(volume, runtime);

    expectMiddleSliceFailed(
      volume,
      updates,
      'File pixel-1 decoded to Float32Array samples; the volume holds Uint16Array'
    );
  });

  it('fails a slice whose decoded values the volume buffer cannot hold', async () => {
    const decode = valueDecoder();
    // A signed value written into the unsigned buffer, as the range measured it.
    const decoder: WholeInstanceDecode = async (request, signal) => {
      const image = await decode(request, signal);
      return image.data[0] === 1
        ? {
            ...image,
            data: new Uint16Array(16).fill(0xffff),
            range: [[-1, -1]],
          }
        : image;
    };
    const volume = stack(3);

    const updates = await loadAll(volume, runtimeWith(decoder));

    expectMiddleSliceFailed(
      volume,
      updates,
      expect.stringMatching(
        /^File pixel-1 has pixel values the volume it belongs to cannot represent\. Its pixel values run from -1 to -1, but the volume's buffer is Uint16Array/
      )
    );
  });

  it('judges a Float32 volume by the frame ranges a decoder measured before conversion', async () => {
    const decode = valueDecoder();
    // 2^24 + 1 rounds to 2^24 in Float32, so only the measured range shows it.
    const unheld = 2 ** 24 + 1;
    const decoder: WholeInstanceDecode = async (request, signal) => {
      const image = await decode(request, signal);
      return image.data[0] === 1
        ? {
            ...image,
            data: new Float32Array(16).fill(unheld),
            range: [[unheld, unheld]],
            frameRanges: [[unheld, unheld]],
          }
        : image;
    };
    const signed = pixelSlice(1, { tags: { '0028|0103': '1' } });
    const volume = allocated([pixelSlice(0), signed, pixelSlice(2)]);

    const updates = await loadAll(volume, runtimeWith(decoder));

    expect(volume.data).toBeInstanceOf(Float32Array);
    expect(updates.find((update) => update.slot === 1)).toMatchObject({
      error: expect.objectContaining({
        message: expect.stringContaining(
          `Its pixel values run from ${unheld} to ${unheld}`
        ),
      }),
    });
    expect(sliceValues(volume)).toEqual([0, undefined, 2]);
  });

  it('reorders reads around a focus that moves while a slice decodes', async () => {
    const decoded: number[] = [];
    const decode = valueDecoder(decoded);
    const resume = Promise.withResolvers<void>();
    const decoder: WholeInstanceDecode = async (request, signal) => {
      const image = await decode(request, signal);
      if (decoded.length === 1) await resume.promise;
      return image;
    };
    let focus = 4;
    const { volume, reads, readStarted } = recordedStack(9);

    const loading = loadAll(volume, runtimeWith(decoder), {
      focus: () => focus,
      readConcurrency: 1,
    });
    // Slice 4 is decoding and the one read allowed ahead has begun.
    await readStarted(2);
    focus = 7;
    resume.resolve();
    await loading;

    expect(reads).toEqual([4, 0, 7, 3, 5, 1, 6, 8, 2]);
    expect(decoded).toEqual(reads);
  });

  it('decodes the slice read ahead nearest a focus that moved while a slice decoded', async () => {
    const decoded: number[] = [];
    const decode = valueDecoder(decoded);
    const { volume, readStarted } = recordedStack(9);
    // Slice 4 decodes until 0 and 8 are read and a fourth read begins.
    const ahead = readStarted(4);
    const decoder: WholeInstanceDecode = async (request, signal) => {
      const image = await decode(request, signal);
      if (decoded.length === 1) await ahead;
      return image;
    };
    let focus = 4;

    const loading = loadAll(volume, runtimeWith(decoder), {
      focus: () => focus,
      readConcurrency: 3,
    });
    await ahead;
    focus = 7;
    await loading;

    expect(decoded.slice(0, 2)).toEqual([4, 8]);
  });

  it('reads ahead of a busy decoder, holding at most readConcurrency undecoded', async () => {
    const readConcurrency = 3;
    const decodesStarted: number[] = [];
    const decode = valueDecoder();
    const { volume, reads, readStarted } = recordedStack(8);
    let mostOutstanding = 0;
    const ahead = readStarted(1 + readConcurrency);
    const decoder: WholeInstanceDecode = async (request, signal) => {
      decodesStarted.push(0);
      mostOutstanding = Math.max(
        mostOutstanding,
        reads.length - decodesStarted.length
      );
      // The first decode waits until the reads behind it have all started.
      if (decodesStarted.length === 1) await ahead;
      return decode(request, signal);
    };

    const updates = await loadAll(volume, runtimeWith(decoder), {
      readConcurrency,
    });

    expect(updates).toHaveLength(8);
    expect(reads).toHaveLength(8);
    expect(mostOutstanding).toBeLessThanOrEqual(readConcurrency);
  });

  it('runs at most decodeConcurrency decodes at once', async () => {
    let active = 0;
    let peak = 0;
    const gate = Promise.withResolvers<void>();
    const twoStarted = Promise.withResolvers<void>();
    const decode = valueDecoder();
    const decoder: WholeInstanceDecode = async (request, signal) => {
      active += 1;
      peak = Math.max(peak, active);
      if (active === 2) twoStarted.resolve();
      await gate.promise;
      active -= 1;
      return decode(request, signal);
    };

    const loading = loadAll(stack(5), runtimeWith(decoder, 2));
    await twoStarted.promise;
    gate.resolve();

    expect(await loading).toHaveLength(5);
    expect(peak).toBe(2);
  });

  it('names the file of a failed read and keeps loading the rest', async () => {
    const reset = new Error('connection reset');
    const failing: ByteSource = {
      read: () =>
        new ReadableStream({
          pull: (controller) => controller.error(reset),
        }),
    };
    const volume = allocated([
      pixelSlice(0),
      { ...pixelSlice(1), source: failing },
      pixelSlice(2),
    ]);

    const updates = await loadAll(volume, runtimeWith(valueDecoder()));

    expect(errorsWithCause(updates)).toEqual([
      [1, 'File pixel-1 could not be read: connection reset', reset],
    ]);
    expect(sliceValues(volume)).toEqual([0, undefined, 2]);
  });

  it('stops reading and yields nothing more once aborted', async () => {
    const decoded: number[] = [];
    const [below, above] = [hangingSource(), hangingSource()];
    const volume = allocated([
      { ...pixelSlice(0), source: below.source },
      pixelSlice(1),
      { ...pixelSlice(2), source: above.source },
    ]);
    const controller = new AbortController();
    const updates = loadVolume(volume, {
      runtime: runtimeWith(valueDecoder(decoded), 2),
      signal: controller.signal,
    })[Symbol.asyncIterator]();

    const first = await updates.next();
    await Promise.all([below.pulled, above.pulled]);
    const reason = new DOMException('closed', 'AbortError');
    controller.abort(reason);

    expect(first.value).toMatchObject({ slot: 1 });
    expect(await updates.next()).toEqual({ done: true, value: undefined });
    expect(await below.canceled).toBe(reason);
    expect(await above.canceled).toBe(reason);
    expect(decoded).toEqual([1]);
    expect(sliceValues(volume)).toEqual([undefined, 1, undefined]);
  });

  it('keeps decoding while the consumer waits, marking slices loaded only as they are yielded', async () => {
    const decoded: number[] = [];
    const decode = valueDecoder(decoded);
    const lastStarted = Promise.withResolvers<void>();
    const decoder: WholeInstanceDecode = (request, signal) => {
      if (decoded.length === 4) lastStarted.resolve();
      return decode(request, signal);
    };
    const volume = stack(5);
    const updates = loadVolume(volume, {
      runtime: runtimeWith(decoder),
      signal: new AbortController().signal,
    })[Symbol.asyncIterator]();

    const first = await updates.next();
    // One decode at a time, so the fifth starts only after four were written.
    await lastStarted.promise;

    expect(first.value).toMatchObject({ slot: 2 });
    expect(decoded.slice(0, 4).map((slice) => volume.data[slice * 16])).toEqual(
      decoded.slice(0, 4)
    );
    expect(sliceValues(volume)).toEqual([
      undefined,
      undefined,
      2,
      undefined,
      undefined,
    ]);
    const rest: VolumeUpdate[] = [];
    for (
      let next = await updates.next();
      !next.done;
      next = await updates.next()
    )
      rest.push(next.value);
    expect(rest.map((update) => update.slot)).toEqual(decoded.slice(1));
    expect(sliceValues(volume)).toEqual([0, 1, 2, 3, 4]);
  });

  it('writes nothing into the buffer once aborted', async () => {
    const controller = new AbortController();
    // Returning synchronously queues any write ahead of the load's own return.
    const decoder: WholeInstanceDecode = ({ bytes }) => {
      controller.abort();
      return slicePixels(bytes);
    };
    const volume = stack(3);

    const updates = await Array.fromAsync(
      loadVolume(volume, {
        runtime: runtimeWith(decoder),
        signal: controller.signal,
      })
    );
    // The decode settles in microtasks, so a write it made would land by now.
    await new Promise((resolve) => setTimeout(resolve));

    expect(updates).toEqual([]);
    expect(volume.data.every((sample) => sample === 0)).toBe(true);
    expect(sliceValues(volume)).toEqual([undefined, undefined, undefined]);
  });

  it('ends and stops the codec worker when the runtime is disposed mid-decode', async () => {
    const started = Promise.withResolvers<void>();
    const resets: unknown[] = [];
    const hangingLane = (): CodecLane => ({
      run: () => {
        started.resolve();
        return new Promise(() => {});
      },
      reset: (reason) => resets.push(reason),
    });
    const runtime = createDicomRuntime(
      {
        decoders: ({ rle }) => singleDecoderTable(rle),
        decodeConcurrency: 1,
      },
      hangingLane
    );
    runtimes.push(runtime);
    const encapsulated = [0, 1].map((z) => ({
      ...pixelSlice(z, { tags: { [Tags.BitsAllocated]: '16' } }),
      pixelData: { offset: 0, valueOffset: 0, vr: 'OB' },
      source: fromBlob(
        new Blob([encapsulatedPixelData({ frames: [[new Uint8Array(2)]] })])
      ),
    }));

    const loading = loadAll(allocated(encapsulated), runtime);
    await started.promise;
    runtime.dispose();

    expect(await loading).toEqual([]);
    expect(resets).not.toHaveLength(0);
    expect(resets[0]).toMatchObject({ name: 'AbortError' });
  });

  it('carries decoded slices into a grown volume without decoding them again', async () => {
    const decoded: number[] = [];
    const runtime = runtimeWith(valueDecoder(decoded));
    const [first, middle, last] = [0, 1, 2].map((z) => pixelSlice(z));
    const sparse = allocated([first, last]);
    await loadAll(sparse, runtime);

    const grown = allocated([first, middle, last], sparse);
    expect(sliceValues(grown)).toEqual([0, undefined, 2]);
    decoded.length = 0;
    await loadAll(grown, runtime);
    expect(decoded).toEqual([1]);

    decoded.length = 0;
    expect(await loadAll(grown, runtime)).toEqual([]);
    expect(decoded).toEqual([]);
  });

  it('copies nothing into a volume whose buffer type changed', async () => {
    const runtime = runtimeWith(valueDecoder());
    const [first, last] = [0, 2].map((z) => pixelSlice(z));
    const unsigned = allocated([first, last]);
    await loadAll(unsigned, runtime);

    const signed = pixelSlice(1, { tags: { '0028|0103': '1' } });
    const grown = allocated([first, signed, last], unsigned);

    expect(grown.data).toBeInstanceOf(Float32Array);
    expect(sliceValues(grown)).toEqual([undefined, undefined, undefined]);
  });
});

/** Slices 0 to 2, slice 1 read from a URL whose responses `answer` gives in turn. */
const answeredStack = (answer: (request: number) => Promise<Response>) => {
  let requests = 0;
  const fetchFn: typeof fetch = () => {
    requests += 1;
    return answer(requests);
  };
  const volume = allocated([
    pixelSlice(0),
    {
      ...pixelSlice(1),
      source: fromUrl('https://example.test/1.dcm', { fetch: fetchFn }),
    },
    pixelSlice(2),
  ]);
  return { volume, requests: () => requests };
};

const offline = () => Promise.reject(new TypeError('Failed to fetch'));
const status = (code: number) => async () =>
  new Response(null, { status: code });

/** Records each retry `loadVolume` pauses before, without pausing. */
const retries = () => {
  const asked: number[] = [];
  const retryDelay = (retry: number) => {
    asked.push(retry);
    return 0;
  };
  return { asked, retryDelay };
};

const errorsOf = (updates: VolumeUpdate[]) =>
  updates.flatMap((update) =>
    'error' in update ? [[update.slot, update.error.message]] : []
  );

describe('loadVolume retries', () => {
  it.each([
    ['a network error', offline],
    ['HTTP 503', status(503)],
    ['HTTP 429', status(429)],
    ['HTTP 408', status(408)],
  ])('reads a slice again after %s and loads it', async (_, failure) => {
    const { volume, requests } = answeredStack((request) =>
      request === 1 ? failure() : Promise.resolve(new Response('1'))
    );
    const { asked, retryDelay } = retries();

    const updates = await loadAll(volume, runtimeWith(valueDecoder()), {
      retryDelay,
    });

    expect(errorsOf(updates)).toEqual([]);
    expect(sliceValues(volume)).toEqual([0, 1, 2]);
    expect(requests()).toBe(2);
    expect(asked).toEqual([1]);
  });

  it('fails a slice whose read fails three times, naming the last failure', async () => {
    const { volume, requests } = answeredStack(status(502));
    const { asked, retryDelay } = retries();

    const updates = await loadAll(volume, runtimeWith(valueDecoder()), {
      retryDelay,
    });

    expect(errorsOf(updates)).toEqual([
      [
        1,
        'File pixel-1 could not be read: HTTP 502 for https://example.test/1.dcm after 3 attempts',
      ],
    ]);
    expect(requests()).toBe(3);
    expect(asked).toEqual([1, 2]);
    expect(sliceValues(volume)).toEqual([0, undefined, 2]);
  });

  it.each([
    ['HTTP 404', status(404)],
    ['HTTP 403', status(403)],
  ])('reads a slice once when the server answers %s', async (_, failure) => {
    const { volume, requests } = answeredStack(failure);
    const { asked, retryDelay } = retries();

    const updates = await loadAll(volume, runtimeWith(valueDecoder()), {
      retryDelay,
    });

    expect(errorsOf(updates)).toHaveLength(1);
    expect(requests()).toBe(1);
    expect(asked).toEqual([]);
  });

  it('reads a slice once when a file cannot be read or its pixels do not decode', async () => {
    const unreadable: ByteSource = {
      read: () =>
        new ReadableStream({
          start: (controller) =>
            controller.error(new DOMException('gone', 'NotReadableError')),
        }),
    };
    const { volume, reads } = recordedStack(3);
    const members = [...volume.members];
    members[0] = { ...members[0], source: unreadable };
    const decode = valueDecoder();
    const decoder: WholeInstanceDecode = async (request, signal) => {
      const image = await decode(request, signal);
      if (image.data[0] === 2) throw new Error('corrupt pixel data');
      return image;
    };
    const { asked, retryDelay } = retries();

    const updates = await loadAll(allocated(members), runtimeWith(decoder), {
      retryDelay,
    });

    expect(errorsOf(updates).map(([slot]) => slot)).toEqual([0, 2]);
    expect(reads.filter((slice) => slice === 2)).toEqual([2]);
    expect(asked).toEqual([]);
  });

  it('reads a slice once when code outside fetch throws a TypeError', async () => {
    const broken: ByteSource = {
      read: () =>
        new ReadableStream({
          start: (controller) =>
            controller.error(new TypeError('reading is not a function')),
        }),
    };
    const members = [...stack(3).members];
    let brokenReads = 0;
    members[1] = {
      ...members[1],
      source: {
        read: (signal, range) => {
          brokenReads += 1;
          return broken.read(signal, range);
        },
      },
    };
    const { asked, retryDelay } = retries();

    const updates = await loadAll(
      allocated(members),
      runtimeWith(valueDecoder()),
      { retryDelay }
    );

    expect(errorsOf(updates)).toEqual([
      [1, 'File pixel-1 could not be read: reading is not a function'],
    ]);
    expect(brokenReads).toBe(1);
    expect(asked).toEqual([]);
  });

  it('tries the reads after a full wave of failed ones once each', async () => {
    const count = 240;
    let requests = 0;
    const members = Array.from({ length: count }, (_, z) => ({
      ...pixelSlice(z),
      source: fromUrl(`https://example.test/${z}.dcm`, {
        fetch: () => {
          requests += 1;
          return offline();
        },
      }),
    }));
    const runtime = runtimeWith(valueDecoder());
    const wave = runtime.readConcurrency;

    const updates = await loadAll(allocated(members), runtime, {
      retryDelay: () => 0,
    });

    expect(errorsOf(updates)).toHaveLength(count);
    // Every slice is asked once; only reads already under way when the wave
    // failed ask again, twice each.
    expect(requests).toBeGreaterThanOrEqual(count + 2 * wave);
    expect(requests).toBeLessThanOrEqual(count + 2 * 2 * wave);
    const tried = errorsOf(updates).filter(([, message]) =>
      String(message).endsWith('after 3 attempts')
    );
    expect(tried.length).toBeLessThanOrEqual(2 * wave);
  });

  // With one read at a time, slices are read in the order 2, 0, 4, 1, 3, and
  // slice 2 fails every attempt.
  it.each([
    ['retries a read that follows one that succeeded', 4, [2], offline],
    ['tries once a read that directly follows', 0, [2, 0], offline],
    ['retries a read that follows a refused one', 0, [2], status(404)],
  ])('after a read fails, %s', async (_, flaky, lost, failure) => {
    let flakyFailed = false;
    const members = [0, 1, 2, 3, 4].map((z) => ({
      ...pixelSlice(z),
      source: fromUrl(`https://example.test/${z}.dcm`, {
        fetch: async () => {
          if (z === 2) return failure();
          if (z === flaky && !flakyFailed) {
            flakyFailed = true;
            return offline();
          }
          return new Response(String(z));
        },
      }),
    }));

    const updates = await loadAll(
      allocated(members),
      runtimeWith(valueDecoder()),
      { readConcurrency: 1, retryDelay: () => 0 }
    );

    expect(errorsOf(updates).map(([slot]) => slot)).toEqual(lost);
  });

  /** The pauses before the two retries of a read, with Math.random giving `random`. */
  const backoffPauses = async (random: number) => {
    vi.spyOn(Math, 'random').mockReturnValue(random);
    const asked: number[] = [];
    const { volume } = answeredStack((request) => {
      asked.push(Date.now());
      return request < 3 ? offline() : Promise.resolve(new Response('1'));
    });
    let settled = false;
    const loading = loadAll(volume, runtimeWith(valueDecoder())).finally(() => {
      settled = true;
    });
    // Fake time moves only from timer to timer, so the gaps are the pauses.
    while (!settled) await vi.advanceTimersToNextTimerAsync();
    expect(errorsOf(await loading)).toEqual([]);
    return asked.slice(1).map((at, index) => at - asked[index]);
  };

  it('pauses a quarter to half a second, then half a second to a second', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      expect(await backoffPauses(0)).toEqual([250, 500]);
      const [first, second] = await backoffPauses(0.999);
      // Fake timers count whole milliseconds.
      expect(first).toBeGreaterThanOrEqual(499);
      expect(first).toBeLessThanOrEqual(500);
      expect(second).toBeGreaterThanOrEqual(999);
      expect(second).toBeLessThanOrEqual(1000);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it('stops waiting to read again once aborted', async () => {
    const { volume, requests } = answeredStack(offline);
    const controller = new AbortController();
    const paused = Promise.withResolvers<void>();

    const loading = Array.fromAsync(
      loadVolume(volume, {
        runtime: runtimeWith(valueDecoder()),
        signal: controller.signal,
        retryDelay: () => {
          paused.resolve();
          return 60_000;
        },
      })
    );
    await paused.promise;
    controller.abort(new DOMException('closed', 'AbortError'));

    await loading;
    expect(requests()).toBe(1);
    expect(volume.loaded[1]).toBe(0);
  });
});

describe('loadVolume without a working focus', () => {
  it('loads every slice when focus throws', async () => {
    const decoded: number[] = [];
    const { volume } = recordedStack(5);

    const updates = await loadAll(volume, runtimeWith(valueDecoder(decoded)), {
      focus: () => {
        throw new Error('no view shows the volume');
      },
      readConcurrency: 1,
    });

    expect(errorsOf(updates)).toEqual([]);
    expect(decoded).toEqual([2, 0, 4, 1, 3]);
  });

  it('keeps the order where focus last pointed when it starts throwing', async () => {
    const decoded: number[] = [];
    let calls = 0;
    const { volume } = recordedStack(5);

    await loadAll(volume, runtimeWith(valueDecoder(decoded)), {
      focus: () => {
        calls += 1;
        if (calls > 1) throw new Error('no view shows the volume');
        return 4;
      },
      readConcurrency: 1,
    });

    expect(decoded[0]).toBe(4);
    expect(new Set(decoded).size).toBe(5);
  });

  it('ends with the error that stopped it starting work, rather than waiting forever', async () => {
    const broken = new Error('range support unknowable');
    const runtime = createDicomRuntime({
      decodeConcurrency: 1,
      ...decodingFirstByte((bytes) => {
        const { value, ...pixels } = slicePixels(bytes);
        return { ...pixels, data: pixels.data.fill(value) };
      }),
    });
    runtimes.push(runtime);
    const members = [0, 1, 2].map((z) => {
      const slice = pixelSlice(z);
      return z === 2
        ? {
            ...slice,
            source: {
              ...slice.source,
              rangeSupport: () => {
                throw broken;
              },
            },
          }
        : slice;
    });

    // One read at a time, so slice 2's starts as slice 0's settles.
    await expect(
      loadAll(allocated(members), runtime, { readConcurrency: 1 })
    ).rejects.toBe(broken);
  });
});
