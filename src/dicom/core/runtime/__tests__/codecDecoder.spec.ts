import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  createCodecDecoders,
  createCodecLane,
  type CodecLane,
} from '../codecDecoder';
import {
  decodeCodecFrames,
  type CodecJob,
  type FrameCodec,
  type FrameShape,
} from '../../pixels/codecFrames';
import type { Instance } from '../../instance/readInstance';
import {
  deflatedFile,
  instanceOf,
  pixelInstance,
  plannedUnits,
  withNumber,
} from '../../pixels/__tests__/pixelFixture';
import { decodeDeflatedJob } from '../../pixels/deflatedJob';
import { defaultDecoderTable, planDecode } from '../../pixels/decoderTable';
import { decodeNativeFramesJob } from '../../pixels/nativeFrame';
import type { PixelDecoder } from '../../pixels/pixelDecoder';
import type { VolumeBufferConstructor } from '../../volume/pixelFormat';
import type { NativePixelOptions } from '@/tests/nativePixelDicom';
import { encapsulatedPixelData } from '@/tests/specs/syntheticDicom';
import { channelWorkers } from './workerFixture';

const HTJ2K_LOSSLESS = '1.2.840.10008.1.2.4.201';

// Two by two pixels of three samples, as OpenJPH returns color.
const RGB = Uint8Array.from([
  10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120,
]);

/** A lane that decodes with the codec `codecOf` gives each job, as the codec worker does. */
const codecLane =
  (codecOf: (job: CodecJob) => FrameCodec) => (): CodecLane => ({
    run: async (job) =>
      job.codec === 'native'
        ? decodeNativeFramesJob(job)
        : job.codec === 'deflated'
          ? decodeDeflatedJob(job)
          : decodeCodecFrames(codecOf(job), job),
    reset: () => {},
  });

/** Every frame's samples of a job back to back, at one codestream precision. */
type JobSamples = FrameShape &
  Readonly<{ bytes: Uint8Array; precision: number }>;

/** A lane whose codec decodes each frame of a job to its share of `decode`'s samples. */
const finishingLane = (decode: (job: CodecJob) => JobSamples) =>
  codecLane((job) => {
    const { bytes, precision, ...shape } = decode(job);
    const length = bytes.length / job.frames.length;
    return (frame) => {
      const index = job.frames.indexOf(frame);
      return {
        shape,
        precision,
        samples: bytes.slice(index * length, (index + 1) * length),
      };
    };
  });

/** A lane whose codec decodes every job to these two by two color samples. */
const colorLane = (samples: Uint8Array) =>
  finishingLane(() => ({
    bytes: samples.slice(),
    columns: 2,
    rows: 2,
    components: 3,
    bytesPerSample: 1,
    precision: 8,
  }));
const rgbLane = colorLane(RGB);

// Gray, red, green and blue in full range YCbCr, and the RGB they convert to.
const YBR = Uint8Array.from([
  128, 128, 128, 76, 85, 255, 150, 44, 21, 29, 255, 107,
]);
const YBR_AS_RGB = [128, 128, 128, 254, 0, 0, 0, 255, 1, 0, 0, 254];

/** The pixels each of the decoder's units decodes from one read of these frames. */
async function decodeUnits(
  decoder: PixelDecoder,
  instance: Instance,
  Target: VolumeBufferConstructor,
  codestreams?: readonly Uint8Array[]
) {
  const units = plannedUnits(decoder, instance, Target);
  const count = units.reduce((sum, unit) => sum + unit.frames, 0);
  const bytes = encapsulatedPixelData({
    frames: (
      codestreams ?? Array.from({ length: count }, () => new Uint8Array(2))
    ).map((frame) => [frame]),
  });
  const { signal } = new AbortController();
  return Promise.all(units.map((unit) => unit.decode(bytes, signal)));
}

/** The pixels of a single frame instance's one unit. */
const decodeWhole = async (...args: Parameters<typeof decodeUnits>) => {
  const [pixels, ...rest] = await decodeUnits(...args);
  expect(rest).toEqual([]);
  return pixels;
};

/** Codestreams of this many bytes that each repeat their frame's one sample. */
const repeatedSamples = (samples: readonly number[], bytes: number) =>
  samples.map((sample) => new Uint8Array(bytes).fill(sample));

/** Decodes a frame that repeats a byte to that one sample, at `precision`. */
const repeatedByteCodec =
  (job: CodecJob, precision: (sample: number) => number = () => 8) =>
  (frame: Uint8Array) => ({
    shape: job.shape,
    precision: precision(frame[0]),
    samples: frame.slice(0, 1),
  });

v8.setFlagsFromString('--expose_gc');
const collectGarbage = vm.runInNewContext('gc') as () => void;

const EIGHT_SAMPLES = [10, 11, 12, 13, 14, 15, 16, 17];

const eightFrames = () =>
  encapsulatedInstance({ rows: 1, columns: 1, bitsAllocated: 8, frames: 8 });

/** The header with Pixel Data of undefined length, as a delimited fragment sequence has. */
const delimited = (instance: Instance) => ({
  ...instance,
  pixelData: { ...instance.pixelData!, length: undefined },
});

/** The header of an instance whose Pixel Data is encapsulated. */
async function encapsulatedInstance(options: NativePixelOptions) {
  return delimited((await pixelInstance(options)).instance);
}

const htj2kInstance = async (options: NativePixelOptions) => ({
  ...(await encapsulatedInstance(options)),
  transferSyntaxUid: HTJ2K_LOSSLESS,
});

const colorInstance = (photometric: string) =>
  htj2kInstance({
    rows: 2,
    columns: 2,
    samplesPerPixel: 3,
    bitsAllocated: 8,
    photometric,
  });

/** Decodes a color instance with a codec that returns `samples`, expecting these RGB samples. */
async function expectColor(
  codec: keyof ReturnType<typeof createCodecDecoders>['decoders'],
  photometric: string,
  samples: Uint8Array,
  expected: readonly number[]
) {
  const decoder = createCodecDecoders(1, colorLane(samples)).decoders[codec];

  const pixels = await decodeWhole(
    decoder,
    await colorInstance(photometric),
    Uint8Array
  );

  expect(Array.from(pixels.data)).toEqual(expected);
  expect(pixels).toMatchObject({ size: [2, 2, 1], components: 3 });
}

describe('codec decoders', () => {
  it.each([
    ['htj2k', 'RGB'],
    ['htj2k', 'YBR_RCT'],
    ['htj2k', 'YBR_ICT'],
    ['jpeg2000', 'YBR_RCT'],
    ['jpeg2000', 'YBR_ICT'],
    ['jpeg', 'YBR_FULL'],
    ['jpeg', 'YBR_FULL_422'],
    ['jpeg', 'YBR_PARTIAL_422'],
    ['jpeg', 'YBR_PARTIAL_420'],
  ] as const)(
    'decodes %s %s color to the RGB samples its codec returns',
    (codec, photometric) =>
      expectColor(codec, photometric, RGB, Array.from(RGB))
  );

  it.each([
    ['htj2k', 'YBR_FULL'],
    ['htj2k', 'YBR_FULL_422'],
    ['jpeg2000', 'YBR_FULL'],
    ['jpeg2000', 'YBR_FULL_422'],
    ['rle', 'YBR_FULL'],
    ['rle', 'YBR_FULL_422'],
    ['jpegLossless', 'YBR_FULL'],
    ['jpegLossless', 'YBR_FULL_422'],
    ['jpegLs', 'YBR_FULL'],
    ['jpegLs', 'YBR_FULL_422'],
  ] as const)(
    'converts the fully sampled YCbCr %s returns for %s to RGB',
    (codec, photometric) => expectColor(codec, photometric, YBR, YBR_AS_RGB)
  );

  it('rescales each frame by its own Pixel Value Transformation', async () => {
    const lane = finishingLane(({ firstFrame }) => ({
      bytes: new Uint8Array(
        Uint16Array.from([1, 2, 3, 4].slice(firstFrame * 2, firstFrame * 2 + 2))
          .buffer
      ),
      columns: 2,
      rows: 1,
      components: 1,
      bytesPerSample: 2,
      precision: 16,
    }));
    const decoder = createCodecDecoders(1, lane).decoders.htj2k;
    const instance = await htj2kInstance({
      sopClassUid: '1.2.840.10008.5.1.4.1.1.2.1',
      rows: 1,
      columns: 2,
      frames: 2,
      frameRescales: [
        [1, 0],
        [2, 10],
      ],
    });

    const units = await decodeUnits(decoder, instance, Int16Array);

    expect(units.map(({ data }) => Array.from(data))).toEqual([
      [1, 2],
      [16, 18],
    ]);
    expect(units.map(({ range }) => range)).toEqual([[[1, 2]], [[16, 18]]]);
  });

  it('declines color that nothing turns into RGB', async () => {
    const decoder = createCodecDecoders(1, rgbLane).decoders.htj2k;

    expect(
      decoder.plan(await colorInstance('YBR_PARTIAL_420'), Uint8Array)
    ).toEqual({ declined: expect.stringMatching(/YBR_PARTIAL_420/) });
  });

  it.each([16, 12])(
    'decodes JPEG samples held in %i bits allocated as whole 16 bit words',
    async (bitsAllocated) => {
      const shapes: unknown[] = [];
      const lane = finishingLane(({ shape }) => {
        shapes.push(shape);
        return {
          ...shape,
          precision: 12,
          bytes: new Uint8Array(Uint16Array.from([0x0abc, 0xffff]).buffer),
        };
      });
      const { jpeg } = createCodecDecoders(1, lane).decoders;
      const instance = await encapsulatedInstance({
        rows: 1,
        columns: 2,
        bitsStored: 12,
      });

      const pixels = await decodeWhole(
        jpeg,
        withNumber(instance, '00280100', bitsAllocated),
        Uint16Array
      );

      expect(shapes).toEqual([
        { columns: 2, rows: 1, components: 1, bytesPerSample: 2 },
      ]);
      expect(Array.from(pixels.data)).toEqual([0x0abc, 0x0fff]);
    }
  );

  it.each([
    ['a delimited fragment sequence to its end', true],
    ['a fragment sequence of defined length within that length', false],
  ])('reads %s', async (_name, isDelimited) => {
    const { instance } = await pixelInstance({ rows: 1, columns: 2 });
    const { valueOffset: start, length } = instance.pixelData!;
    const { rle } = createCodecDecoders(1, rgbLane).decoders;

    const units = rle.plan(
      isDelimited ? delimited(instance) : instance,
      Uint16Array
    );

    expect('declined' in units ? units : units[0].range).toEqual(
      isDelimited ? { start } : { start, end: start + length! }
    );
  });

  it('hands the worker what the header says and a codestream may not', async () => {
    const jobs: unknown[] = [];
    const finished = {
      data: new Uint16Array(6),
      size: [3, 2, 1] as const,
      components: 1,
    };
    const lane: CodecLane = {
      run: async (job) => {
        if ('frames' in job) jobs.push({ ...job, frames: job.frames.length });
        return finished;
      },
      reset: () => {},
    };
    const frameFormat = expect.objectContaining({
      rows: 2,
      columns: 3,
      samplesPerPixel: 1,
      planar: false,
      bitsAllocated: 16,
    });
    const { rle } = createCodecDecoders(1, () => lane).decoders;
    const instance = await encapsulatedInstance({
      rows: 2,
      columns: 3,
      frames: 2,
      planarConfiguration: 1,
    });

    const units = await decodeUnits(rle, instance, Uint16Array);

    expect(jobs).toEqual(
      [0, 1].map((firstFrame) => ({
        codec: 'rle',
        frames: 1,
        firstFrame,
        shape: { columns: 3, rows: 2, components: 1, bytesPerSample: 2 },
        photometricInterpretation: 'MONOCHROME2',
        formats: [frameFormat],
        keepsPrecision: false,
        target: 'Uint16Array',
      }))
    );
    expect(units).toEqual([finished, finished]);
  });

  it('rejects frames a codec decodes to another shape than the header declares', async () => {
    const lane = finishingLane((job) => ({
      ...job.shape,
      rows: 4,
      precision: 16,
      bytes: new Uint8Array(48),
    }));
    const { rle } = createCodecDecoders(1, lane).decoders;

    await expect(
      decodeWhole(
        rle,
        await encapsulatedInstance({ rows: 2, columns: 3 }),
        Uint16Array
      )
    ).rejects.toThrow(
      'RLE frames decode to 3x4, 1 sample of 16 bits; the header declares 3x2, 1 sample of 16 bits'
    );
  });

  it.each([
    ['jpeg2000', 'keeps', [644, 3]],
    ['jpegLossless', 'masks off', [132, 3]],
  ] as const)(
    '%s %s the bits a codestream holds beyond Bits Stored',
    async (codec, _rule, samples) => {
      const lane = finishingLane((job) => ({
        ...job.shape,
        precision: 10,
        bytes: new Uint8Array(Uint16Array.from([644, 3]).buffer),
      }));
      const decoder = createCodecDecoders(1, lane).decoders[codec];

      const pixels = await decodeWhole(
        decoder,
        await encapsulatedInstance({ rows: 1, columns: 2, bitsStored: 8 }),
        Uint16Array
      );

      expect(Array.from(pixels.data)).toEqual(samples);
    }
  );

  it('decodes on a fresh worker after a WASM codec throws', async () => {
    const { workers, createWorker } = channelWorkers({
      decode: (job: CodecJob) => {
        if (workers.length === 1) throw new Error('corrupt codestream');
        return decodeCodecFrames(
          () => ({
            shape: job.shape,
            precision: 16,
            samples: Uint8Array.of(7, 0),
          }),
          job
        );
      },
    });
    const { decoders, dispose } = createCodecDecoders(1, () =>
      createCodecLane(createWorker)
    );
    const instance = await encapsulatedInstance({ rows: 1, columns: 1 });

    await expect(
      decodeWhole(decoders.jpegLs, instance, Uint16Array)
    ).rejects.toThrow('corrupt codestream');
    const pixels = await decodeWhole(decoders.jpegLs, instance, Uint16Array);
    dispose(new Error('done'));

    expect(Array.from(pixels.data)).toEqual([7]);
    expect(workers).toEqual([{ terminated: true }, { terminated: true }]);
  });

  it('decodes on a fresh worker after a WASM codec throws for a later frame of a run', async () => {
    const { workers, createWorker } = channelWorkers({
      decode: (job: CodecJob) =>
        decodeCodecFrames((frame) => {
          if (frame[0] === 2) throw new Error('corrupt codestream');
          return { shape: job.shape, precision: 16, samples: frame.slice() };
        }, job),
    });
    const { decoders, dispose } = createCodecDecoders(1, () =>
      createCodecLane(createWorker)
    );
    // A High Bit above Bits Stored - 1 makes both frames one run.
    const instance = await encapsulatedInstance({
      rows: 1,
      columns: 1,
      frames: 2,
      bitsStored: 12,
      highBit: 15,
    });
    const codestreams = [Uint8Array.of(0x10, 0), Uint8Array.of(2, 0)];

    const [pixels] = await decodeUnits(
      decoders.jpegLs,
      instance,
      Uint16Array,
      codestreams
    );
    const afterFirst = workers.map((worker) => ({ ...worker }));
    await decodeUnits(decoders.jpegLs, instance, Uint16Array, codestreams);
    const created = workers.length;
    dispose(new Error('done'));

    expect(Array.from(pixels.data)).toEqual([1]);
    expect(pixels.missing?.message).toBe(
      'JPEG-LS frame 2 did not decode: corrupt codestream'
    );
    expect(afterFirst).toEqual([{ terminated: true }]);
    expect(created).toBe(2);
  });

  it('keeps its worker after a JavaScript codec throws', async () => {
    const { workers, createWorker } = channelWorkers({
      decode: (job: CodecJob) =>
        decodeCodecFrames((frame) => {
          if (frame[0] === 0) throw new Error('corrupt codestream');
          return repeatedByteCodec(job)(frame);
        }, job),
    });
    const { decoders, dispose } = createCodecDecoders(1, () =>
      createCodecLane(createWorker)
    );
    const instance = await encapsulatedInstance({
      rows: 1,
      columns: 1,
      bitsAllocated: 8,
    });

    await expect(
      decodeUnits(decoders.rle, instance, Uint8Array, [Uint8Array.of(0, 0)])
    ).rejects.toThrow('corrupt codestream');
    const [pixels] = await decodeUnits(decoders.rle, instance, Uint8Array, [
      Uint8Array.of(7, 7),
    ]);
    const kept = workers.map((worker) => ({ ...worker }));
    dispose(new Error('done'));

    expect(Array.from(pixels.data)).toEqual([7]);
    expect(kept).toEqual([{ terminated: false }]);
  });

  it('decodes a frame of several fragments again from the same read', async () => {
    const { createWorker } = channelWorkers({
      decode: (job: CodecJob) => decodeCodecFrames(repeatedByteCodec(job), job),
    });
    const { decoders, dispose } = createCodecDecoders(1, () =>
      createCodecLane(createWorker)
    );
    const units = plannedUnits(
      decoders.rle,
      await encapsulatedInstance({ rows: 1, columns: 1, bitsAllocated: 8 }),
      Uint8Array
    );
    const bytes = encapsulatedPixelData({
      frames: [[Uint8Array.of(7, 7), Uint8Array.of(8, 8)]],
    });
    const { signal } = new AbortController();

    const first = await units[0].decode(bytes, signal);
    const second = await units[0].decode(bytes, signal);
    dispose(new Error('done'));

    expect([first, second].map(({ data }) => Array.from(data))).toEqual([
      [7],
      [7],
    ]);
  });

  it('plans an instance as runs of frames that decode on their own', async () => {
    const jobs: number[][] = [];
    const lane = codecLane((job) => {
      jobs.push([job.firstFrame, job.frames.length]);
      return repeatedByteCodec(job);
    });
    const { rle } = createCodecDecoders(4, lane).decoders;
    const large = await encapsulatedInstance({
      rows: 1,
      columns: 1,
      bitsAllocated: 8,
      frames: 130,
    });

    const plan = plannedUnits(rle, large, Uint8Array);
    const units = await decodeUnits(
      rle,
      await eightFrames(),
      Uint8Array,
      repeatedSamples(EIGHT_SAMPLES, 1)
    );

    expect(plan.map(({ firstFrame, frames }) => [firstFrame, frames])).toEqual([
      ...Array.from({ length: 43 }, (_, index) => [index * 3, 3]),
      [129, 1],
    ]);
    expect(jobs).toEqual(EIGHT_SAMPLES.map((_, frame) => [frame, 1]));
    expect(units.map(({ data }) => Array.from(data))).toEqual(
      EIGHT_SAMPLES.map((sample) => [sample])
    );
  });

  it("plans as many frames a unit as a caller's framesPerUnit says", async () => {
    const { rle } = createCodecDecoders(1, rgbLane).decoders;
    const instance = await encapsulatedInstance({
      rows: 1,
      columns: 1,
      bitsAllocated: 8,
      frames: 5,
    });

    const plan = plannedUnits(rle, instance, Uint8Array, {
      framesPerUnit: 2,
    });

    expect(plan.map(({ firstFrame, frames }) => [firstFrame, frames])).toEqual([
      [0, 2],
      [2, 2],
      [4, 1],
    ]);
  });

  it("keeps an instance whose High Bit every word must agree with one unit whatever a caller's framesPerUnit says", async () => {
    const { rle } = createCodecDecoders(1, rgbLane).decoders;
    const instance = await encapsulatedInstance({
      rows: 1,
      columns: 1,
      frames: 3,
      bitsAllocated: 16,
      bitsStored: 12,
      highBit: 15,
    });

    const plan = plannedUnits(rle, instance, Uint16Array, {
      framesPerUnit: 1,
    });

    expect(plan.map(({ firstFrame, frames }) => [firstFrame, frames])).toEqual([
      [0, 3],
    ]);
  });

  it('judges a High Bit above Bits Stored - 1 over every frame of an instance', async () => {
    // 12 bit two's complement, low aligned: 0xC00 is -1024.
    const frameWords = [
      [0xc00, 0xc00, 0xc00, 0xc00],
      [0xc00, 0x028, 0x033, 0xc00],
    ];
    const lane = finishingLane((job) => ({
      bytes: new Uint8Array(
        Uint16Array.from(
          frameWords
            .slice(job.firstFrame, job.firstFrame + job.frames.length)
            .flat()
        ).buffer
      ),
      columns: 2,
      rows: 2,
      components: 1,
      bytesPerSample: 2,
      precision: 16,
    }));
    const { rle } = createCodecDecoders(2, lane).decoders;
    const instance = await encapsulatedInstance({
      rows: 2,
      columns: 2,
      frames: 2,
      bitsAllocated: 16,
      bitsStored: 12,
      highBit: 15,
      pixelRepresentation: 1,
    });

    const units = await decodeUnits(rle, instance, Int16Array);

    expect(units.map(({ data }) => Array.from(data))).toEqual([
      [-1024, -1024, -1024, -1024, -1024, 40, 51, -1024],
    ]);
  });

  /** Decodes 65 one-sample frames, in runs of two, where frame 6 decodes as `late` says. */
  const decodeLate = async (late: (sample: number) => number) => {
    const lane = codecLane((job) => repeatedByteCodec(job, late));
    const { rle } = createCodecDecoders(4, lane).decoders;
    const samples = Array.from({ length: 65 }, (_, frame) => 10 + frame);
    return decodeUnits(
      rle,
      await encapsulatedInstance({
        rows: 1,
        columns: 1,
        bitsAllocated: 8,
        frames: samples.length,
      }),
      Uint8Array,
      repeatedSamples(samples, 1)
    );
  };

  it.each([
    [
      'a frame that does not decode by its place in the instance',
      () => {
        throw new Error('corrupt');
      },
      'RLE frame 6 did not decode: corrupt',
    ],
    [
      'a frame whose depth differs from the first of its run',
      () => 12,
      'RLE frame 6 differs in size or depth from frame 5',
    ],
  ])(
    'keeps the frames of a run before %s, and names it',
    async (_name, late, message) => {
      // Frames 5 and 6 share the third run.
      const units = await decodeLate((sample) => (sample === 15 ? late() : 8));

      expect(units[2]).toMatchObject({
        size: [1, 1, 1],
        missing: expect.objectContaining({ message }),
      });
      expect(Array.from(units[2].data)).toEqual([14]);
      expect(units[3]).not.toHaveProperty('missing');
    }
  );

  it('fails a run whose first frame does not decode', async () => {
    await expect(
      decodeLate((sample) => {
        if (sample === 14) throw new Error('corrupt');
        return 8;
      })
    ).rejects.toThrow('RLE frame 5 did not decode: corrupt');
  });

  it.each([
    ['first', [0, 1, 2, 3, 4, 5, 6, 7]],
    ['last', [1, 2, 3, 4, 5, 6, 7, 0]],
  ])(
    'decodes each run of an instance at its own codestream precision, frame 1 settling %s',
    async (_when, order) => {
      // Every word is 0x2001; frame 1's codestream states 16 bits, the rest 12.
      const lane = finishingLane((job) => ({
        ...job.shape,
        precision: job.firstFrame === 0 ? 16 : 12,
        bytes: new Uint8Array(Uint16Array.of(0x2001).buffer),
      }));
      const { jpeg2000 } = createCodecDecoders(1, lane).decoders;
      const units = plannedUnits(
        jpeg2000,
        await encapsulatedInstance({
          rows: 1,
          columns: 1,
          bitsStored: 12,
          frames: 8,
        }),
        Uint16Array
      );
      const bytes = encapsulatedPixelData({
        frames: units.map(() => [new Uint8Array(2)]),
      });
      const { signal } = new AbortController();

      const samples: number[] = [];
      for (const unit of order) {
        const { data } = await units[unit].decode(bytes, signal);
        samples[unit] = data[0];
      }

      expect(samples).toEqual([0x2001, 1, 1, 1, 1, 1, 1, 1]);
    }
  );

  it('inflates and decodes a deflated instance on a codec lane', async () => {
    const jobs: Array<[string, number]> = [];
    const lane = (): CodecLane => ({
      run: async (job) => {
        if (job.codec !== 'deflated') throw new Error(`No ${job.codec} here`);
        jobs.push([job.codec, job.frameCount]);
        return decodeDeflatedJob(job);
      },
      reset: () => {},
    });
    const table = defaultDecoderTable(createCodecDecoders(1, lane).decoders);
    const bytes = await deflatedFile({
      rows: 1,
      columns: 2,
      frames: 2,
      words: [1, 2, 3, 4],
    });
    const plan = planDecode(table, await instanceOf(bytes), Int16Array);
    if ('error' in plan) throw plan.error;

    const pixels = await Promise.all(
      plan.units.map((unit) => unit.decode(bytes, new AbortController().signal))
    );

    expect(jobs).toEqual([['deflated', 2]]);
    expect(pixels.map(({ data }) => Array.from(data))).toEqual([[1, 2, 3, 4]]);
  });

  it('lets go of a read once its units decode', async () => {
    const lane = codecLane((job) => repeatedByteCodec(job));
    const { rle } = createCodecDecoders(1, lane).decoders;
    const units = plannedUnits(
      rle,
      await encapsulatedInstance({ rows: 1, columns: 1, bitsAllocated: 8 }),
      Uint8Array
    );

    const read = await (async () => {
      const bytes = encapsulatedPixelData({ frames: [[Uint8Array.of(7)]] });
      await units[0].decode(bytes, new AbortController().signal);
      return new WeakRef(bytes.buffer);
    })();
    // A weakly held object stays alive until the current job ends.
    await new Promise(setImmediate);
    collectGarbage();

    expect(units).toHaveLength(1);
    expect(read.deref()).toBeUndefined();
  });
});
