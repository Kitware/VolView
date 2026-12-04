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
import {
  frameCount,
  type DecodedPixels,
  type PixelDecoder,
} from '../pixels/pixelDecoder';
import type { ByteRange } from '../source/byteSource';
import {
  volumeBufferName,
  type VolumeBufferConstructor,
} from '../volume/pixelFormat';
import { createComlinkLane } from './comlinkLane';
import { createLanePool, type Lane } from './lanePool';
import { linkedController, ownedBytes } from '../utils';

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

// The worker takes ownership of what it is sent.
type CodecPool = Readonly<{
  run: ReturnType<typeof createLanePool<CodecWorkerJob, CodecPixels>>['run'];
  workers: number;
}>;

/** Codestream bytes per job, about, below which a job costs more in messages than it saves. */
const BATCH_BYTES = 64 * 1024;

type FrameBatch = Readonly<{ firstFrame: number; frames: Uint8Array[] }>;

/**
 * Consecutive frames in at most `workers` batches of about equal bytes, so
 * every worker decodes a share and messages stay few.
 */
function frameBatches(frames: readonly Uint8Array[], workers: number) {
  const total = frames.reduce((sum, frame) => sum + frame.length, 0);
  const count = Math.max(1, Math.min(workers, Math.floor(total / BATCH_BYTES)));
  let start = 0;
  const batchOf = frames.map((frame) => {
    const batch = Math.min(
      count - 1,
      Math.floor((start * count) / Math.max(total, 1))
    );
    start += frame.length;
    return batch;
  });
  return frames.reduce<FrameBatch[]>((batches, frame, index) => {
    if (index > 0 && batchOf[index] === batchOf[index - 1])
      batches[batches.length - 1].frames.push(frame);
    else batches.push({ firstFrame: index, frames: [frame] });
    return batches;
  }, []);
}

/** Batches' pixels as one run of frames, which must share a codestream precision. */
function joinBatches(
  name: CodecName,
  batches: readonly FrameBatch[],
  parts: readonly CodecPixels[],
  Target: VolumeBufferConstructor
): DecodedPixels {
  const [{ size, components, precision }] = parts;
  const differs = parts.findIndex((part) => part.precision !== precision);
  if (differs >= 0)
    throw differingFrame(CODEC_NAMES[name], batches[differs].firstFrame, 0);
  if (parts.length === 1) return parts[0];
  const frames = parts.reduce((sum, part) => sum + part.size[2], 0);
  const data = new Target(size[0] * size[1] * components * frames);
  parts.reduce((offset, part) => {
    data.set(part.data, offset);
    return offset + part.data.length;
  }, 0);
  const range = parts.reduce<DecodedPixels['range']>(
    (joined, { range: own }) =>
      joined &&
      own &&
      joined.map(
        ([low, high], component) =>
          [
            Math.min(low, own[component][0]),
            Math.max(high, own[component][1]),
          ] as const
      ),
    parts[0].range
  );
  const frameRanges = parts.every((part) => part.frameRanges)
    ? parts.flatMap((part) => part.frameRanges!)
    : undefined;
  return {
    data,
    size: [size[0], size[1], frames],
    components,
    range,
    frameRanges,
  };
}

/**
 * Reads an instance's Pixel Data whole, then decodes batches of its frames
 * on as many codec workers at once, each finishing its frames as native ones.
 */
const codecDecoder = (name: CodecName, pool: CodecPool): PixelDecoder => ({
  name: CODEC_NAMES[name],
  plan: (instance, Target) => {
    const capability = codecCapability(instance, CODECS[name]);
    if ('declined' in capability) return capability;
    const { format, range } = capability;
    const frames = frameCount(instance.dataset);
    const photometricInterpretation = getDatasetText(
      instance.dataset,
      Tags.PhotometricInterpretation
    );
    const job = {
      codec: name,
      shape: shapeOf(format),
      photometricInterpretation,
      keepsPrecision: CODECS[name].keepsPrecision ?? false,
      target: volumeBufferName(Target),
    };
    const batchJob = ({ firstFrame, frames: batch }: FrameBatch) => ({
      ...job,
      firstFrame,
      frames: batch.map(ownedBytes),
      formats: frameFormats(format, instance.dataset, batch.length, firstFrame),
    });
    return [
      {
        firstFrame: 0,
        frames,
        range,
        decode: async (bytes, signal) => {
          const batches = frameBatches(
            splitEncapsulatedFrames(bytes, frames),
            pool.workers
          );
          // One failed batch fails the instance, so its siblings stop.
          const { controller, release } = linkedController(signal);
          try {
            const parts = await Promise.all(
              batches.map((batch) =>
                pool.run(batchJob(batch), controller.signal).catch((error) => {
                  controller.abort(error);
                  throw error;
                })
              )
            );
            return joinBatches(name, batches, parts, Target);
          } finally {
            release();
          }
        },
      },
    ];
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
  const codecPool = { run: pool.run, workers: count };
  return {
    decoders: {
      native: createNativeFrameDecoder({
        decodeShared: (job, signal) =>
          pool.run(
            { ...job, codec: 'native', value: ownedBytes(job.value) },
            signal
          ),
      }),
      htj2k: codecDecoder('htj2k', codecPool),
      jpeg: codecDecoder('jpeg', codecPool),
      jpeg2000: codecDecoder('jpeg2000', codecPool),
      jpegLossless: codecDecoder('jpegLossless', codecPool),
      jpegLs: codecDecoder('jpegLs', codecPool),
      rle: codecDecoder('rle', codecPool),
    },
    dispose: pool.dispose,
  };
}
