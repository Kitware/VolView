import * as Comlink from 'comlink';
import type { Instance } from '../instance/readInstance';
import { getDatasetText } from '../metadata/datasetAccess';
import { Tags } from '../metadata/dicomTags';
import type { CodecWorker } from '../pixels/codec.worker';
import {
  CODEC_NAMES,
  type CodecName,
  type CodecWorkerJob,
  type FrameShape,
} from '../pixels/codecFrames';
import { createDeflatedDecoder } from '../pixels/deflatedDecoder';
import {
  encapsulatedRange,
  splitEncapsulatedFrames,
} from '../pixels/encapsulatedFrames';
import {
  claimedShift,
  createNativeFrameDecoder,
  frameFormats,
  framesPerUnit,
  nativeCapability,
  type NativeFramesJob,
  type NativePixelFormat,
} from '../pixels/nativeFrame';
import {
  frameCount,
  type DecodedPixels,
  type PixelDecoder,
} from '../pixels/pixelDecoder';
import type { ByteRange } from '../source/byteSource';
import { volumeBufferName } from '../volume/pixelFormat';
import { createComlinkLane } from './comlinkLane';
import { createLanePool, type Lane } from './lanePool';
import { cachedBy, ownedBytes } from '../utils';

export type CodecLane = Lane<CodecWorkerJob, DecodedPixels>;
export type CreateCodecLane = () => CodecLane;

const createCodecWorker = () =>
  new Worker(new URL('../pixels/codec.worker.ts', import.meta.url), {
    type: 'module',
  });

// Codecs written in JavaScript, which a throw leaves sound.
const SCRIPT_CODECS = new Set<CodecWorkerJob['codec']>([
  'native',
  'deflated',
  'jpegLossless',
  'rle',
]);

/**
 * A failed WASM decode, or one that kept only the frames before a frame that
 * failed, drops the worker, since a codec that threw may have left its stack
 * and heap corrupt. A JavaScript codec's failure keeps it. A worker that
 * crashed or was stopped is dropped either way.
 */
export const createCodecLane = (
  createWorker = createCodecWorker
): CodecLane => {
  const lane = createComlinkLane<CodecWorker, CodecWorkerJob, DecodedPixels>(
    createWorker,
    'DICOM codec',
    (remote, job) =>
      remote.decode(
        Comlink.transfer(
          job,
          ('value' in job ? [job.value] : job.frames).map(
            ({ buffer }) => buffer as ArrayBuffer
          )
        )
      )
  );
  return {
    ...lane,
    run: (job) =>
      SCRIPT_CODECS.has(job.codec)
        ? lane.run(job)
        : lane.run(job).then(
            (pixels) => {
              if (pixels.missing) lane.reset(pixels.missing);
              return pixels;
            },
            (error) => {
              lane.reset(error);
              throw error;
            }
          ),
  };
};

const decodedFrom =
  (photometrics: string[], photometricInterpretation: string) =>
  (format: NativePixelFormat) =>
    photometrics.includes(format.photometricInterpretation)
      ? { ...format, photometricInterpretation }
      : format;

// The codec undoes a codestream's color transform, so those samples come back RGB.
const colorTransformedAsRgb = decodedFrom(['YBR_RCT', 'YBR_ICT'], 'RGB');

// libjpeg-turbo converts the YCbCr a JPEG stream holds to RGB.
const jpegColorAsRgb = decodedFrom(
  ['YBR_FULL', 'YBR_FULL_422', 'YBR_PARTIAL_422', 'YBR_PARTIAL_420'],
  'RGB'
);

// A codec hands back every sample of every pixel, whatever a stream subsamples.
const fullySampled = decodedFrom(['YBR_FULL_422'], 'YBR_FULL');

const codestreamColor = (format: NativePixelFormat) =>
  fullySampled(colorTransformedAsRgb(format));

type Codec = Readonly<{
  maxBitsAllocated: number;
  /** The format of the samples the codec returns, where not the header's. */
  decodedAs: (format: NativePixelFormat) => NativePixelFormat;
  /**
   * Whether a codestream precision above Bits Stored is kept, as GDCM and
   * pydicom keep a JPEG 2000 stream's. Other streams carry unused high bits
   * that Bits Stored masks off.
   */
  keepsPrecision?: boolean;
}>;

const CODECS: Record<CodecName, Codec> = {
  htj2k: {
    maxBitsAllocated: 16,
    decodedAs: codestreamColor,
    keepsPrecision: true,
  },
  jpeg: { maxBitsAllocated: 16, decodedAs: jpegColorAsRgb },
  jpeg2000: {
    maxBitsAllocated: 16,
    decodedAs: codestreamColor,
    keepsPrecision: true,
  },
  jpegLossless: { maxBitsAllocated: 16, decodedAs: fullySampled },
  jpegLs: { maxBitsAllocated: 16, decodedAs: fullySampled },
  rle: { maxBitsAllocated: 32, decodedAs: fullySampled },
};

type CodecCapability =
  | Readonly<{ format: NativePixelFormat; range: ByteRange }>
  | Readonly<{ declined: string }>;

function codecCapability(instance: Instance, codec: Codec): CodecCapability {
  const { pixelData } = instance;
  if (!pixelData) return { declined: 'The header locates no Pixel Data' };
  const capability = nativeCapability(instance, true, codec.decodedAs);
  if (capability.kind === 'declined') return { declined: capability.reason };
  const { format } = capability;
  if (format.bitsAllocated > codec.maxBitsAllocated)
    return { declined: `Bits Allocated ${format.bitsAllocated}` };
  return {
    // A codec returns whole bytes of interleaved samples.
    format: {
      ...format,
      planar: false,
      bitsAllocated: Math.ceil(format.bitsAllocated / 8) * 8,
    },
    range: encapsulatedRange(pixelData),
  };
}

const shapeOf = (format: NativePixelFormat): FrameShape => ({
  columns: format.columns,
  rows: format.rows,
  components: format.samplesPerPixel,
  bytesPerSample: format.bitsAllocated / 8,
});

type CodecRun = ReturnType<
  typeof createLanePool<CodecWorkerJob, DecodedPixels>
>['run'];

/** Decode units per compressed instance, so its frames show as they decode. */
const UNITS_PER_INSTANCE = 64;

/**
 * Consecutive runs of an instance's frames, each one decode on a codec
 * worker: `size` frames a run, the last holding what is left.
 */
const frameGroups = (frames: number, size: number) =>
  Array.from({ length: Math.ceil(frames / size) }, (_, index) => ({
    firstFrame: index * size,
    frames: Math.min(size, frames - index * size),
  }));

/**
 * Reads an instance's Pixel Data whole, once for every unit, and decodes
 * each unit's run of frames on a codec worker, finishing them as native ones:
 * a 64th of the frames a unit, or a caller's `framesPerUnit`. An instance
 * whose High Bit every word must agree with is one unit.
 */
const codecDecoder = (name: CodecName, run: CodecRun): PixelDecoder => ({
  name: CODEC_NAMES[name],
  plan: (instance, Target, options) => {
    const capability = codecCapability(instance, CODECS[name]);
    if ('declined' in capability) return capability;
    const { format, range } = capability;
    const frames = frameCount(instance.dataset);
    const job = {
      codec: name,
      shape: shapeOf(format),
      photometricInterpretation: getDatasetText(
        instance.dataset,
        Tags.PhotometricInterpretation
      ),
      keepsPrecision: CODECS[name].keepsPrecision ?? false,
      target: volumeBufferName(Target),
    };
    // Units share one read, which hands them one array, so its frames split once.
    const codestreams = cachedBy((bytes: Uint8Array) =>
      splitEncapsulatedFrames(bytes, frames)
    );
    const groups =
      claimedShift(format) > 0
        ? [{ firstFrame: 0, frames }]
        : frameGroups(
            frames,
            framesPerUnit(options, Math.ceil(frames / UNITS_PER_INSTANCE))
          );
    return groups.map(({ firstFrame, frames: count }) => ({
      firstFrame,
      frames: count,
      range,
      // A unit past the frames the value holds fails; one they end inside
      // decodes those it holds.
      decode: async (bytes, signal) => {
        const { frames: held, missing } = codestreams(bytes);
        const group = held.slice(firstFrame, firstFrame + count);
        if (group.length === 0) throw missing;
        // The split outlives this decode, so the worker takes copies.
        const pixels = await run(
          {
            ...job,
            firstFrame,
            frames: group.map((frame) => frame.slice()),
            formats: frameFormats(
              format,
              instance.dataset,
              group.length,
              firstFrame
            ),
          },
          signal
        );
        // A frame that failed to decode is lost before the value ran out.
        return group.length < count
          ? { ...pixels, missing: pixels.missing ?? missing }
          : pixels;
      },
    }));
  },
});

/**
 * One decoder per codec, the deflated decoder, and the native decoder, whose
 * units that cover a whole instance decode on the same workers. All decode on at most `count`
 * shared workers at once. `dispose` settles running and queued decodes.
 */
export function createCodecDecoders(
  count: number,
  createLane: CreateCodecLane = createCodecLane
) {
  const pool = createLanePool(
    Array.from({ length: count }, () => createLane())
  );
  const valueJob =
    (codec: 'native' | 'deflated') =>
    (job: NativeFramesJob, signal: AbortSignal) =>
      pool.run({ ...job, codec, value: ownedBytes(job.value) }, signal);
  return {
    decoders: {
      native: createNativeFrameDecoder({ decodeShared: valueJob('native') }),
      deflated: createDeflatedDecoder(valueJob('deflated')),
      htj2k: codecDecoder('htj2k', pool.run),
      jpeg: codecDecoder('jpeg', pool.run),
      jpeg2000: codecDecoder('jpeg2000', pool.run),
      jpegLossless: codecDecoder('jpegLossless', pool.run),
      jpegLs: codecDecoder('jpegLs', pool.run),
      rle: codecDecoder('rle', pool.run),
    },
    dispose: pool.dispose,
  };
}
