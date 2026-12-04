import * as Comlink from 'comlink';
import type { Instance } from '../instance/readInstance';
import { getDatasetText } from '../metadata/datasetAccess';
import { Tags } from '../metadata/dicomTags';
import type { CodecWorker } from '../pixels/codec.worker';
import {
  CODEC_NAMES,
  differingFrame,
  type CodecName,
  type CodecPixels,
  type CodecWorkerJob,
  type FrameShape,
} from '../pixels/codecFrames';
import { splitEncapsulatedFrames } from '../pixels/encapsulatedFrames';
import {
  createNativeFrameDecoder,
  frameFormats,
  nativeCapability,
  type NativePixelFormat,
} from '../pixels/nativeFrame';
import { frameCount, type PixelDecoder } from '../pixels/pixelDecoder';
import type { ByteRange } from '../source/byteSource';
import { volumeBufferName } from '../volume/pixelFormat';
import { createComlinkLane } from './comlinkLane';
import { createLanePool, type Lane } from './lanePool';
import { ownedBytes } from '../utils';

export type CodecLane = Lane<CodecWorkerJob, CodecPixels>;
export type CreateCodecLane = () => CodecLane;

const createCodecWorker = () =>
  new Worker(new URL('../pixels/codec.worker.ts', import.meta.url), {
    type: 'module',
  });

/**
 * A failed decode drops the worker, since a WASM codec that threw may have
 * left its stack and heap corrupt.
 */
export const createCodecLane = (
  createWorker = createCodecWorker
): CodecLane => {
  const lane = createComlinkLane<CodecWorker, CodecWorkerJob, CodecPixels>(
    createWorker,
    'DICOM codec',
    (remote, job) =>
      remote.decode(
        Comlink.transfer(
          job,
          (job.codec === 'native' ? [job.value] : job.frames).map(
            ({ buffer }) => buffer as ArrayBuffer
          )
        )
      )
  );
  return {
    ...lane,
    run: (job) =>
      lane.run(job).catch((error) => {
        lane.reset(error);
        throw error;
      }),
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
  const start = pixelData.valueOffset;
  return {
    // A codec returns whole bytes of interleaved samples.
    format: {
      ...format,
      planar: false,
      bitsAllocated: Math.ceil(format.bitsAllocated / 8) * 8,
    },
    // Some writers give the fragment sequence a length instead of a delimiter.
    range:
      pixelData.length === undefined
        ? { start }
        : { start, end: start + pixelData.length },
  };
}

const shapeOf = (format: NativePixelFormat): FrameShape => ({
  columns: format.columns,
  rows: format.rows,
  components: format.samplesPerPixel,
  bytesPerSample: format.bitsAllocated / 8,
});

type CodecRun = ReturnType<
  typeof createLanePool<CodecWorkerJob, CodecPixels>
>['run'];

/** Decode units per compressed instance, so its frames show as they decode. */
const UNITS_PER_INSTANCE = 64;

/** Consecutive runs of an instance's frames, each one decode on a codec worker. */
const frameGroups = (frames: number) => {
  const size = Math.ceil(frames / UNITS_PER_INSTANCE);
  return Array.from({ length: Math.ceil(frames / size) }, (_, index) => ({
    firstFrame: index * size,
    frames: Math.min(size, frames - index * size),
  }));
};

/**
 * Reads an instance's Pixel Data whole, once for every unit, and decodes
 * each unit's run of frames on a codec worker, finishing them as native ones.
 * Every unit must decode at the codestream precision the first one did.
 */
const codecDecoder = (name: CodecName, run: CodecRun): PixelDecoder => ({
  name: CODEC_NAMES[name],
  plan: (instance, Target) => {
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
    // Units share one read, so its frames split once.
    let split: { buffer: ArrayBufferLike; frames: Uint8Array[] } | undefined;
    const codestreams = (bytes: Uint8Array) => {
      if (split?.buffer !== bytes.buffer)
        split = {
          buffer: bytes.buffer,
          frames: splitEncapsulatedFrames(bytes, frames),
        };
      return split.frames;
    };
    let first: { frame: number; precision?: number } | undefined;
    return frameGroups(frames).map(({ firstFrame, frames: count }) => ({
      firstFrame,
      frames: count,
      range,
      decode: async (bytes, signal) => {
        const group = codestreams(bytes).slice(firstFrame, firstFrame + count);
        const { precision, ...pixels } = await run(
          {
            ...job,
            firstFrame,
            frames: group.map(ownedBytes),
            formats: frameFormats(format, instance.dataset, count, firstFrame),
          },
          signal
        );
        first ??= { frame: firstFrame, precision };
        if (precision !== first.precision)
          throw differingFrame(CODEC_NAMES[name], firstFrame, first.frame);
        return pixels;
      },
    }));
  },
});

/**
 * One decoder per codec, and the native decoder, whose units that cover a
 * whole instance decode on the same workers. All decode on at most `count`
 * shared workers at once. `dispose` settles running and queued decodes.
 */
export function createCodecDecoders(
  count: number,
  createLane: CreateCodecLane = createCodecLane
) {
  const pool = createLanePool(
    Array.from({ length: count }, () => createLane())
  );
  return {
    decoders: {
      native: createNativeFrameDecoder({
        decodeShared: (job, signal) =>
          pool.run(
            { ...job, codec: 'native', value: ownedBytes(job.value) },
            signal
          ),
      }),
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
