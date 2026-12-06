import { afterEach, describe, expect, it } from 'vitest';
import {
  createDicomRuntime,
  type DicomRuntime,
} from '../../runtime/createDicomRuntime';
import { readInstance } from '../../instance/readInstance';
import {
  fromBlob,
  fromUrl,
  type ByteRange,
  type ByteSource,
} from '../../source/byteSource';
import { loadVolume, type VolumeUpdate } from '../loadVolume';
import type { CodecLane } from '../../runtime/codecDecoder';
import {
  decodeEncapsulatedFrames,
  finishCodecFrames,
  type CodecWorkerJob,
} from '../../pixels/codecFrames';
import {
  defaultDecoderTable,
  singleDecoderTable,
} from '../../pixels/decoderTable';
import {
  createNativeFrameDecoder,
  decodeNativeFramesJob,
} from '../../pixels/nativeFrame';
import {
  wholeInstanceDecoder,
  type DecodeUnit,
  type PixelDecoder,
} from '../../pixels/pixelDecoder';
import { nextTask } from '../../utils';
import { allocated } from './volumeFixture';
import {
  EXPLICIT_BE,
  EXPLICIT_LE,
  nativePixelDicom,
  patternWords,
  type NativePixelOptions,
} from '@/tests/nativePixelDicom';
import { encapsulatedPixelData } from '@/tests/specs/syntheticDicom';

const runtimes: DicomRuntime[] = [];
afterEach(() => runtimes.splice(0).forEach((runtime) => runtime.dispose()));

/** Codec lanes that record every job and decode native ones in place. */
const inPlaceLanes = () => {
  const jobs: CodecWorkerJob[] = [];
  const createLane = (): CodecLane => ({
    run: async (job) => {
      jobs.push(job);
      if (job.codec !== 'native') throw new Error(`No ${job.codec} codec here`);
      return decodeNativeFramesJob(job);
    },
    reset: () => {},
  });
  return { jobs, createLane };
};

const nativeOnly = (createLane = inPlaceLanes().createLane) => {
  const runtime = createDicomRuntime({}, createLane);
  runtimes.push(runtime);
  return runtime;
};

const signal = () => new AbortController().signal;

/** A source that records the range of every read it opens. */
const recorded = (source: ByteSource) => {
  const ranges: Array<ByteRange | undefined> = [];
  return {
    ranges,
    source: {
      ...source,
      read: (readSignal: AbortSignal, range?: ByteRange) => {
        ranges.push(range);
        return source.read(readSignal, range);
      },
    } satisfies ByteSource,
  };
};

const blobOf = (bytes: Uint8Array) =>
  fromBlob(new Blob([bytes as Uint8Array<ArrayBuffer>]));

const load = async (
  members: Awaited<ReturnType<typeof readInstance>>[],
  options: {
    readConcurrency?: number;
    abort?: AbortSignal;
    runtime?: DicomRuntime;
  } = {}
) => {
  const volume = allocated(members);
  const runtime = options.runtime ?? nativeOnly();
  const updates: VolumeUpdate[] = [];
  for await (const update of loadVolume(volume, {
    runtime: {
      ...runtime,
      readConcurrency: options.readConcurrency ?? runtime.readConcurrency,
    },
    signal: options.abort ?? signal(),
  }))
    updates.push(update);
  return { volume, updates };
};

const FRAMES = 5;
const multiframe = (options: NativePixelOptions = {}) => {
  const words = patternWords(FRAMES * 6, 16);
  return {
    words,
    bytes: nativePixelDicom({
      rows: 2,
      columns: 3,
      frames: FRAMES,
      words,
      ...options,
    }),
  };
};

/** `multiframe()` with 12 bit samples stored in the high bits of each word. */
const highAlignedMultiframe = () => {
  const words = patternWords(FRAMES * 6, 12);
  const { bytes } = multiframe({
    bitsStored: 12,
    highBit: 15,
    words: words.map((word) => word << 4),
  });
  return { bytes, words };
};

/** Loads `bytes` without its last `missing` bytes; failures as [first slice, last slice, message]. */
const loadCutShort = async (bytes: Uint8Array, missing: number) => {
  const instance = await readInstance(blobOf(bytes), signal());
  const cut = { ...instance, source: blobOf(bytes.subarray(0, -missing)) };
  const { volume, updates } = await load([cut], { readConcurrency: 1 });
  const failed = updates.flatMap((update) =>
    'error' in update
      ? [[update.extent[4], update.extent[5], update.error.message]]
      : []
  );
  return { volume, failed };
};

/** One failure that spans every frame of `multiframe()`. */
const failsWhole = (message: RegExp) => [
  {
    slot: 0,
    extent: [0, 2, 0, 1, 0, FRAMES - 1],
    error: expect.objectContaining({
      message: expect.stringMatching(message),
    }),
  },
];

/** Frame `frame` of `multiframe()`, read from its own range. */
const frameUnit = (valueOffset: number, frame: number): DecodeUnit => {
  const start = valueOffset + frame * 12;
  return {
    firstFrame: frame,
    frames: 1,
    range: { start, end: start + 12 },
    decode: (frameBytes) => ({
      data: new Uint16Array(frameBytes.slice().buffer),
      size: [3, 2, 1],
      components: 1,
    }),
  };
};

/** A runtime whose table reads transfer syntax `codec` with `decoder`. */
const runtimeFor = (
  codec: string,
  decoder: PixelDecoder,
  decodeConcurrency?: number
) => {
  const runtime = createDicomRuntime({
    decodeConcurrency,
    decoders: (decoders) => {
      const table = defaultDecoderTable(decoders);
      return {
        ...table,
        byTransferSyntax: new Map([
          ...table.byTransferSyntax,
          [codec, decoder],
        ]),
      };
    },
  });
  runtimes.push(runtime);
  return runtime;
};

/** A runtime that reads each uncompressed frame of `multiframe()` on its own. */
const frameByFrame = (decodeConcurrency?: number) =>
  runtimeFor(
    EXPLICIT_LE,
    createNativeFrameDecoder({ unitBytes: 1 }),
    decodeConcurrency
  );

/** `multiframe()` allocated from a server that answers every Range with the whole file. */
async function wholeFileMultiframe() {
  const { bytes, words } = multiframe();
  const fetchFn: typeof fetch = async () => new Response(bytes.slice());
  const instance = await readInstance(
    fromUrl('https://example.test/frames.dcm', { fetch: fetchFn }),
    signal()
  );
  return { volume: allocated([instance]), words };
}

/** `frameByFrame`, calling `beforeDecode` as each frame starts decoding. */
const frameByFrameWith = (
  beforeDecode: () => void,
  decodeConcurrency?: number
) => {
  const native = createNativeFrameDecoder({ unitBytes: 1 });
  return runtimeFor(
    EXPLICIT_LE,
    {
      ...native,
      plan: (instance, Target) => {
        const units = native.plan(instance, Target);
        if (!Array.isArray(units)) return units;
        return units.map((unit) => ({
          ...unit,
          decode: (bytes, unitSignal) => {
            beforeDecode();
            return unit.decode(bytes, unitSignal);
          },
        }));
      },
    },
    decodeConcurrency
  );
};

describe('loadVolume with native frames', () => {
  it('loads each frame of a multiframe instance from its own ranged read', async () => {
    const { bytes, words } = multiframe();
    const { source, ranges } = recorded(blobOf(bytes));
    const instance = await readInstance(source, signal());

    const { volume, updates } = await load([instance], {
      readConcurrency: 1,
      runtime: frameByFrame(),
    });

    const start = instance.pixelData!.valueOffset;
    expect(updates.map((update) => update.slot)).toEqual([2, 0, 4, 1, 3]);
    expect(updates[0]).toEqual({
      slot: 2,
      extent: [0, 2, 0, 1, 2, 2],
      range: [
        [Math.min(...words.slice(12, 18)), Math.max(...words.slice(12, 18))],
      ],
    });
    expect(ranges).toEqual([
      undefined,
      ...[2, 0, 4, 1, 3].map((frame) => ({
        start: start + frame * 12,
        end: start + (frame + 1) * 12,
      })),
    ]);
    expect(Array.from(volume.data)).toEqual(words);
  });

  it('reads small frames together, at least 64 KiB a read', async () => {
    const frames = 1030;
    const words = patternWords(frames * 32, 16);
    const { source, ranges } = recorded(
      blobOf(nativePixelDicom({ rows: 4, columns: 8, frames, words }))
    );
    const instance = await readInstance(source, signal());

    const { volume, updates } = await load([instance], { readConcurrency: 1 });

    const start = instance.pixelData!.valueOffset;
    expect(ranges).toEqual([
      undefined,
      { start, end: start + 65_536 },
      { start: start + 65_536, end: start + frames * 64 },
    ]);
    expect(updates.map(({ extent }) => [extent[4], extent[5]])).toEqual([
      [0, 1023],
      [1024, 1029],
    ]);
    expect(Array.from(volume.data)).toEqual(words);
  });

  it.each([
    ['filling their words', multiframe],
    ['in the high bits', highAlignedMultiframe],
  ])(
    'loads the frames a file cut short still holds and fails the rest, samples %s',
    async (_samples, file) => {
      const { bytes, words } = file();

      const { volume, failed } = await loadCutShort(bytes, 18);

      expect(failed).toEqual([
        [
          3,
          4,
          expect.stringMatching(
            /frames 4 to 5 could not be decoded: A frame needs 12 bytes of Pixel Data; 6 were read$/
          ),
        ],
      ]);
      expect(Array.from(volume.loaded)).toEqual([1, 1, 1, 0, 0]);
      expect(Array.from(volume.data.subarray(0, 18))).toEqual(
        words.slice(0, 18)
      );
    }
  );

  it('decodes the frames of a High Bit instance together on a codec lane', async () => {
    const { bytes, words } = highAlignedMultiframe();
    const instance = await readInstance(blobOf(bytes), signal());
    const lanes = inPlaceLanes();

    const { volume } = await load([instance], {
      runtime: nativeOnly(lanes.createLane),
    });

    expect(
      lanes.jobs.map((job) => [
        job.codec,
        job.codec === 'native' && job.frameCount,
      ])
    ).toEqual([['native', FRAMES]]);
    expect(Array.from(volume.data)).toEqual(words);
  });

  it('loads only the frames whose byte pairs a big endian file cut short holds whole', async () => {
    // Frames of 3 bytes in 16 bit words, so the third frame ends inside a word.
    const words = patternWords(FRAMES * 3, 8);
    const bytes = nativePixelDicom({
      transferSyntaxUid: EXPLICIT_BE,
      rows: 1,
      columns: 3,
      frames: FRAMES,
      bitsAllocated: 8,
      pixelDataVr: 'OW',
      words,
    });

    // Leaves 9 of the 16 Pixel Data bytes.
    const { volume, failed } = await loadCutShort(bytes, 7);

    expect(failed).toEqual([
      [
        2,
        4,
        expect.stringMatching(
          /frames 3 to 5 could not be decoded: A frame needs 3 bytes of Pixel Data; 2 were read$/
        ),
      ],
    ]);
    expect(Array.from(volume.loaded)).toEqual([1, 1, 0, 0, 0]);
    expect(Array.from(volume.data.subarray(0, 6))).toEqual(
      words.slice(0, 6).map((_, index) => words[index ^ 1])
    );
  });

  it('reads only the frame that failed when the volume loads again', async () => {
    const { bytes, words } = multiframe();
    const blob = blobOf(bytes);
    const instance = await readInstance(blob, signal());
    const lost = instance.pixelData!.valueOffset + 2 * 12;
    let dropped = false;
    const { source, ranges } = recorded({
      ...blob,
      read: (readSignal, range) => {
        if (range?.start !== lost || dropped)
          return blob.read(readSignal, range);
        dropped = true;
        return new ReadableStream({
          start: (controller) => controller.error(new Error('dropped')),
        });
      },
    });
    const volume = allocated([{ ...instance, source }]);
    const loadAgain = async () => {
      const updates: VolumeUpdate[] = [];
      for await (const update of loadVolume(volume, {
        runtime: frameByFrame(),
        signal: signal(),
      }))
        updates.push(update);
      return updates;
    };

    const first = await loadAgain();
    ranges.length = 0;
    const second = await loadAgain();

    expect(first.filter((update) => 'error' in update)).toHaveLength(1);
    expect(second.map((update) => update.slot)).toEqual([2]);
    expect(ranges).toEqual([{ start: lost, end: lost + 12 }]);
    expect(Array.from(volume.data)).toEqual(words);
  });

  it('reports the float32-rounded range a Float32 volume stores', async () => {
    const { bytes, words } = multiframe({ rescale: [0.1, 0.3] });
    const instance = await readInstance(blobOf(bytes), signal());

    const { volume, updates } = await load([instance]);

    const frame = words.slice(0, 6).map((stored) => stored * 0.1 + 0.3);
    expect(volume.data).toBeInstanceOf(Float32Array);
    expect(updates.find(({ slot }) => slot === 0)).toMatchObject({
      range: [
        [Math.fround(Math.min(...frame)), Math.fround(Math.max(...frame))],
      ],
    });
    expect(Array.from(volume.data.subarray(0, 6))).toEqual(
      frame.map(Math.fround)
    );
  });

  it('reads a single-frame file from its Pixel Data value onwards', async () => {
    const files = [1, 2, 3].map((instance) =>
      nativePixelDicom({
        instance,
        position: [0, 0, instance],
        rescale: [1, -1000],
        bitsStored: 12,
      })
    );
    const sources = files.map((bytes) => recorded(blobOf(bytes)));
    const members = await Promise.all(
      sources.map(({ source }) => readInstance(source, signal()))
    );

    const { volume, updates } = await load(members, { readConcurrency: 1 });

    expect(updates.map((update) => update.slot)).toEqual([1, 0, 2]);
    sources.forEach(({ ranges }, index) =>
      expect(ranges[1]).toEqual({
        start: members[index].pixelData!.valueOffset,
        end: members[index].pixelData!.valueOffset + 30,
      })
    );
    expect(volume.loaded).toEqual(new Uint8Array([1, 1, 1]));
    expect(volume.data).toBeInstanceOf(Int16Array);
  });

  it.each([
    ['honors', 1 + FRAMES],
    ['ignores', 3],
  ] as const)(
    'probes a server that %s Range with one frame, then makes %i requests in all',
    async (behavior, requests) => {
      const { bytes, words } = multiframe();
      const asked: Array<string | null> = [];
      const fetchFn: typeof fetch = async (_url, init) => {
        const range = new Headers(init?.headers).get('Range');
        asked.push(range);
        const [, from, to] = /bytes=(\d+)-(\d+)/.exec(range ?? '') ?? [];
        return behavior === 'honors' && from
          ? new Response(bytes.slice(Number(from), Number(to) + 1), {
              status: 206,
            })
          : new Response(bytes.slice());
      };
      const instance = await readInstance(
        fromUrl('https://example.test/frames.dcm', { fetch: fetchFn }),
        signal()
      );

      const { volume } = await load([instance], { runtime: frameByFrame() });

      const start = instance.pixelData!.valueOffset;
      const frames = (index: number, count = 1) =>
        `bytes=${start + index * 12}-${start + (index + count) * 12 - 1}`;
      const [header, probe, ...rest] = asked;
      expect(header).toBeNull();
      expect(probe).toBe(frames(2));
      expect(rest).toHaveLength(requests - 2);
      expect(rest).toEqual(
        behavior === 'honors'
          ? expect.arrayContaining([0, 1, 3, 4].map((index) => frames(index)))
          : [frames(0, FRAMES)]
      );
      expect(Array.from(volume.data)).toEqual(words);
    }
  );

  it('lets other tasks run between the frames one read made ready', async () => {
    const { volume, words } = await wholeFileMultiframe();
    let time = 0;
    // Every decode outlasts its turn.
    const runtime = frameByFrameWith(() => {
      time += 1000;
    }, 1);
    const events: string[] = [];

    for await (const update of loadVolume(volume, {
      runtime,
      signal: signal(),
      now: () => time,
    })) {
      events.push(`slice ${update.slot}`);
      // The second update is the first frame of the batch read.
      if (events.length === 2) setImmediate(() => events.push('other task'));
    }

    const other = events.indexOf('other task');
    expect(other).toBeGreaterThan(1);
    expect(other).toBeLessThan(events.length - 1);
    expect(Array.from(volume.data)).toEqual(words);
  });

  it('decodes concurrent native frames one per task', async () => {
    const { volume, words } = await wholeFileMultiframe();
    let time = 0;
    let inTask = false;
    let sharedTasks = 0;
    // Every decode outlasts its turn.
    const runtime = frameByFrameWith(() => {
      if (inTask) sharedTasks += 1;
      inTask = true;
      nextTask().then(() => {
        inTask = false;
      });
      time += 1000;
    }, 4);

    for await (const update of loadVolume(volume, {
      runtime,
      signal: signal(),
      now: () => time,
    }))
      expect(update).not.toHaveProperty('error');

    expect(sharedTasks).toBe(0);
    expect(Array.from(volume.data)).toEqual(words);
  });

  it('fails only the frames a failed batch read held, not one still decoding', async () => {
    const codec = '1.2.3.4';
    const { bytes, words } = multiframe({ transferSyntaxUid: codec });
    let rangedReads = 0;
    // Answers Range with the whole file, then fails the read of the rest.
    const fetchFn: typeof fetch = async (_url, init) =>
      new Headers(init?.headers).has('Range') && ++rangedReads === 2
        ? new Response(null, { status: 503 })
        : new Response(bytes.slice());
    const instance = await readInstance(
      fromUrl('https://example.test/frames.dcm', { fetch: fetchFn }),
      signal()
    );
    const firstUpdate = Promise.withResolvers<void>();
    const runtime = runtimeFor(codec, {
      name: 'Per-frame codec',
      plan: ({ pixelData }) =>
        Array.from({ length: FRAMES }, (_, frame) => {
          const unit = frameUnit(pixelData!.valueOffset, frame);
          return {
            ...unit,
            decode: async (frameBytes, decodeSignal) => {
              await firstUpdate.promise;
              return unit.decode(frameBytes, decodeSignal);
            },
          };
        }),
    });
    const volume = allocated([instance]);
    const updates: VolumeUpdate[] = [];

    for await (const update of loadVolume(volume, {
      runtime,
      signal: signal(),
    })) {
      updates.push(update);
      firstUpdate.resolve();
    }

    expect(
      updates.map((update) => [
        'error' in update ? 'failed' : 'loaded',
        update.extent[4],
        update.extent[5],
      ])
    ).toEqual([
      ['failed', 0, 1],
      ['failed', 3, 4],
      ['loaded', 2, 2],
    ]);
    expect(Array.from(volume.loaded)).toEqual([0, 0, 1, 0, 0]);
    expect(Array.from(volume.data.subarray(12, 18))).toEqual(
      words.slice(12, 18)
    );
  });

  it('holds a JPEG 2000 codestream deeper than its 8 bits stored, warning of it', async () => {
    const jpeg2000 = '1.2.840.10008.1.2.4.90';
    const bytes = nativePixelDicom({
      rows: 2,
      columns: 3,
      transferSyntaxUid: jpeg2000,
      bitsStored: 8,
    });
    const instance = await readInstance(blobOf(bytes), signal());
    const samples = [0, 128, 256, 384, 512, 644];
    const runtime = runtimeFor(
      jpeg2000,
      wholeInstanceDecoder('Ten bit codestream', () => ({
        data: Uint16Array.from(samples),
        size: [3, 2, 1],
        components: 1,
      }))
    );

    const { volume, updates } = await load([instance], { runtime });

    expect(updates).toEqual([
      { slot: 0, extent: [0, 2, 0, 1, 0, 0], range: [[0, 644]] },
    ]);
    expect(Array.from(volume.data)).toEqual(samples);
    expect(volume.warnings).toEqual([
      [
        'JPEG 2000 bit depth',
        expect.stringMatching(/8 bits stored of 16 allocated/),
      ],
    ]);
  });

  it('holds each frame of a whole-instance decode at its own rescale slope', async () => {
    const rle = '1.2.840.10008.1.2.5';
    const slopes = [0.5, 0.0015];
    const words = [32767, 100, 0, 5, 32767, 200, 0, 7];
    const bytes = nativePixelDicom({
      sopClassUid: '1.2.840.10008.5.1.4.1.1.130',
      modality: 'PT',
      transferSyntaxUid: rle,
      rows: 2,
      columns: 2,
      frames: 2,
      pixelRepresentation: 1,
      words,
      frameRescales: slopes.map((slope) => [slope, 0]),
    });
    const instance = await readInstance(blobOf(bytes), signal());
    const values = words.map((word, index) => word * slopes[index >> 2]);
    const runtime = runtimeFor(
      rle,
      wholeInstanceDecoder('Rescaling codec', () => ({
        data: Float32Array.from(values),
        size: [2, 2, 2],
        components: 1,
      }))
    );

    const { volume, updates } = await load([instance], { runtime });

    expect(updates.filter((update) => 'error' in update)).toEqual([]);
    expect(volume.data).toBeInstanceOf(Float32Array);
    expect(Array.from(volume.data)).toEqual(values.map(Math.fround));
  });

  it('fails every slice of an instance it cannot decode, without reading pixels', async () => {
    const { bytes } = multiframe({
      transferSyntaxUid: '1.2.840.10008.1.2.4.102',
    });
    const { source, ranges } = recorded(blobOf(bytes));
    const instance = await readInstance(source, signal());

    const { updates } = await load([instance]);

    expect(updates).toEqual(failsWhole(/MPEG-4 .* has no decoder/));
    expect(ranges).toEqual([undefined]);
  });

  it('fails every slice of an instance its decoder declines, saying why', async () => {
    const { bytes } = multiframe({ photometric: 'PALETTE COLOR' });
    const instance = await readInstance(blobOf(bytes), signal());

    const { updates } = await load([instance]);

    expect(updates).toEqual(
      failsWhole(
        /cannot be decoded: Known transfer syntax Explicit VR Little Endian \(1\.2\.840\.10008\.1\.2\.1\): Native frames declined \(No usable Palette Color Lookup Table Descriptor\)$/
      )
    );
  });

  it('loads frame by frame through a per-frame decoder added to the table', async () => {
    const codec = '1.2.3.4';
    const { bytes, words } = multiframe({ transferSyntaxUid: codec });
    const { source, ranges } = recorded(blobOf(bytes));
    const instance = await readInstance(source, signal());
    const runtime = runtimeFor(codec, {
      name: 'Per-frame codec',
      plan: ({ pixelData }) =>
        Array.from({ length: FRAMES }, (_, frame) =>
          frameUnit(pixelData!.valueOffset, frame)
        ),
    });

    const { volume, updates } = await load([instance], {
      readConcurrency: 1,
      runtime,
    });

    const start = instance.pixelData!.valueOffset;
    expect(updates.map((update) => update.slot)).toEqual([2, 0, 4, 1, 3]);
    expect(ranges.slice(1)).toEqual(
      [2, 0, 4, 1, 3].map((frame) => ({
        start: start + frame * 12,
        end: start + (frame + 1) * 12,
      }))
    );
    expect(Array.from(volume.data)).toEqual(words);
  });
});

/** Part `instance` of one concatenation: frames at `zs`, from frame `offset`. */
const concatenationPart = (instance: number, offset: number, zs: number[]) => {
  const words = patternWords(zs.length * 6, 16, instance);
  return {
    words,
    bytes: nativePixelDicom({
      rows: 2,
      columns: 3,
      frames: zs.length,
      words,
      instance,
      extra: [
        { tag: 0x00209161, vr: 'UI', value: '1.2.826.0.1.3680043.10.997.900' },
        { tag: 0x00209162, vr: 'US', value: [instance] },
        { tag: 0x00209228, vr: 'UL', value: [offset] },
        {
          tag: 0x52009230,
          vr: 'SQ',
          value: zs.map((z) => [
            {
              tag: 0x00209113,
              vr: 'SQ',
              value: [[{ tag: 0x00200032, vr: 'DS', value: `0\\0\\${z}` }]],
            },
          ]),
        },
      ],
    }),
  };
};

describe('loadVolume with concatenated frames', () => {
  it('fills each slot with the frame its part places there', async () => {
    const first = concatenationPart(1, 0, [0, 1]);
    const second = concatenationPart(2, 2, [2, 3, 4]);
    const members = await Promise.all(
      [second, first].map(({ bytes }) => readInstance(blobOf(bytes), signal()))
    );

    const { volume, updates } = await load(members);

    expect(updates.filter((update) => 'error' in update)).toEqual([]);
    expect(volume.dimensions).toEqual([3, 2, 5]);
    expect(Array.from(volume.data)).toEqual([...first.words, ...second.words]);
  });

  it('keeps the frames a part loaded when an earlier part joins it', async () => {
    const first = concatenationPart(1, 0, [0, 1]);
    const second = concatenationPart(2, 2, [2, 3, 4]);
    const reads = [first, second].map(({ bytes }) => recorded(blobOf(bytes)));
    const [earlier, later] = await Promise.all(
      reads.map(({ source }) => readInstance(source, signal()))
    );
    const { volume: alone } = await load([later]);
    reads.forEach(({ ranges }) => ranges.splice(0));

    const grown = allocated([later, earlier], alone);
    const runtime = nativeOnly();
    const updates: VolumeUpdate[] = [];
    for await (const update of loadVolume(grown, { runtime, signal: signal() }))
      updates.push(update);

    expect(updates.map(({ extent }) => [extent[4], extent[5]])).toEqual([
      [0, 1],
    ]);
    expect(reads[1].ranges).toEqual([]);
    expect(Array.from(grown.data)).toEqual([...first.words, ...second.words]);
  });
});

describe('loadVolume with compressed frames', () => {
  it('reads a compressed instance once and fills it a run of frames at a time, the middle first', async () => {
    const frames = 130;
    const native = nativePixelDicom({
      rows: 1,
      columns: 1,
      bitsAllocated: 8,
      frames,
    });
    const header = await readInstance(blobOf(native), signal());
    const start = header.pixelData!.valueOffset;
    const pixelData = encapsulatedPixelData({
      frames: Array.from({ length: frames }, (_, frame) => [
        Uint8Array.of(frame),
      ]),
    });
    const { source, ranges } = recorded(
      fromBlob(new Blob([native.subarray(0, start), pixelData] as BlobPart[]))
    );
    const instance = {
      ...header,
      source,
      pixelData: { ...header.pixelData!, length: undefined },
    };
    // Each frame's codestream is its one sample.
    const createLane = (): CodecLane => ({
      run: async (job) => {
        if ('value' in job) throw new Error('not a codec job');
        const decoded = decodeEncapsulatedFrames(
          'RLE',
          (codestream) => ({
            shape: job.shape,
            precision: 8,
            samples: codestream.slice(),
          }),
          job
        );
        return finishCodecFrames('RLE', job, decoded);
      },
      reset: () => {},
    });
    const runtime = createDicomRuntime(
      { decoders: ({ rle }) => singleDecoderTable(rle), decodeConcurrency: 2 },
      createLane
    );
    runtimes.push(runtime);

    const { volume, updates } = await load([instance], { runtime });

    expect(ranges).toEqual([{ start }]);
    expect(updates).toHaveLength(44);
    expect(updates[0]).toMatchObject({
      slot: 63,
      extent: [0, 0, 0, 0, 63, 65],
    });
    expect(Array.from(volume.data)).toEqual(
      Array.from({ length: frames }, (_, frame) => frame)
    );
  });
});
