import { volumeBufferType, type VolumeBufferName } from '../volume/pixelFormat';
import {
  claimedShift,
  decodedComponents,
  writeAlignedFrames,
  writeFramesAtHighBit,
  type NativeFramesJob,
  type NativePixelFormat,
} from './nativeFrame';
import type { DecodedPixels } from './pixelDecoder';

export type FrameShape = Readonly<{
  columns: number;
  rows: number;
  components: number;
  bytesPerSample: number;
}>;

/**
 * One frame's codestream to its samples, which the caller owns: interleaved
 * by component, little endian, with the bits of each sample the codestream
 * holds, which may not be Bits Stored. `signed` is whether the codestream
 * states its samples are signed, where it can.
 */
export type FrameCodec = (frame: Uint8Array) => Readonly<{
  shape: FrameShape;
  precision: number;
  samples: Uint8Array;
  signed?: boolean;
}>;

/** Each codec's name in messages. */
export const CODEC_NAMES = {
  htj2k: 'HTJ2K',
  jpeg: 'JPEG',
  jpeg2000: 'JPEG 2000',
  jpegLossless: 'JPEG Lossless',
  jpegLs: 'JPEG-LS',
  rle: 'RLE',
} as const;

export type CodecName = keyof typeof CODEC_NAMES;

export type CodecJob = Readonly<{
  codec: CodecName;
  /** Consecutive frames' codestreams, each alone in its buffer. */
  frames: readonly Uint8Array[];
  /** The instance's index of the first of `frames`, for messages. */
  firstFrame: number;
  /** The header's frame shape, for codestreams that do not state their own. */
  shape: FrameShape;
  /** The header's, for codestreams that do not state their color space. */
  photometricInterpretation: string;
  /** The frames' formats as `frameFormats` gives them, as the codec returns its samples. */
  formats: readonly NativePixelFormat[];
  /** Whether a codestream precision above Bits Stored is kept. */
  keepsPrecision: boolean;
  /** The element type the finished samples are stored in. */
  target: VolumeBufferName;
}>;

/**
 * A codec's job, uncompressed frames the native decoder reads as one unit,
 * or a deflated file.
 */
export type CodecWorkerJob =
  | CodecJob
  | (NativeFramesJob & Readonly<{ codec: 'native' }>)
  | (NativeFramesJob & Readonly<{ codec: 'deflated' }>);

const sameShape = (a: FrameShape, b: FrameShape) =>
  a.columns === b.columns &&
  a.rows === b.rows &&
  a.components === b.components &&
  a.bytesPerSample === b.bytesPerSample;

// A WASM codec may throw a plain object or a number in place of an Error.
const reasonOf = (error: unknown) => {
  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message === 'string' && message) return message;
  return typeof error === 'string' ? error : 'the codec gave no reason';
};

const differingFrame = (name: string, frame: number, first: number) =>
  new Error(
    `${name} frame ${frame + 1} differs in size or depth from frame ${first + 1}`
  );

const describe = (shape: FrameShape) =>
  `${shape.columns}x${shape.rows}, ${shape.components} ${shape.components === 1 ? 'sample' : 'samples'} of ${shape.bytesPerSample * 8} bits`;

function checkShape(name: string, decoded: FrameShape, declared: FrameShape) {
  if (!sameShape(decoded, declared))
    throw new Error(
      `${name} frames decode to ${describe(decoded)}; the header declares ${describe(declared)}`
    );
}

/**
 * The job's formats with Bits Stored set to the first codestream's precision
 * where that precision decides it: above Bits Stored when the job keeps it,
 * and below Bits Stored for signed samples in a codestream that cannot state
 * a sign, which carries them in that many bits (PS3.5 8.2.3, 8.2.4, 8.2.14).
 */
function codestreamFormats(job: CodecJob, first: ReturnType<FrameCodec>) {
  const { formats, codec } = job;
  const stored = formats[0].bitsStored;
  const signless =
    codec === 'jpegLs' ||
    ((codec === 'jpeg2000' || codec === 'htj2k') && !first.signed);
  const raises = job.keepsPrecision && first.precision > stored;
  const lowers = signless && formats[0].signed && first.precision < stored;
  return raises || lowers
    ? formats.map((format) => ({ ...format, bitsStored: first.precision }))
    : formats;
}

/** The samples of frames from the first, up to one `samplesAt` does not give. */
function heldFrames(
  samplesAt: (index: number) => Uint8Array | undefined,
  frames: number
) {
  const held: Uint8Array[] = [];
  for (let index = 0; index < frames; index += 1) {
    const samples = samplesAt(index);
    if (!samples) break;
    held.push(samples);
  }
  return held;
}

/**
 * Decodes a job's encapsulated frames and finishes each as a native frame in
 * the job's target element type, so no more than one frame's samples are held
 * beside the finished ones, or every frame's where a High Bit above Bits
 * Stored - 1 has to be judged over all of them. A frame after the first that
 * fails keeps the frames before it and is `missing`, with those after it.
 */
export function decodeCodecFrames(
  decodeFrame: FrameCodec,
  job: CodecJob
): DecodedPixels {
  const { frames: codestreams, firstFrame } = job;
  const name = CODEC_NAMES[job.codec];
  const decodedAt = (index: number) => {
    try {
      return decodeFrame(codestreams[index]);
    } catch (error) {
      // The reason goes in the message: a cause does not cross from a worker.
      throw new Error(
        `${name} frame ${firstFrame + index + 1} did not decode: ${reasonOf(error)}`
      );
    }
  };
  const first = decodedAt(0);
  checkShape(name, first.shape, job.shape);
  const formats = codestreamFormats(job, first);
  let missing: Error | undefined;
  // Every frame after the first must decode as the first did.
  const samplesAt = (index: number) => {
    if (index === 0) return first.samples;
    const frame = decodedAt(index);
    if (
      !sameShape(frame.shape, first.shape) ||
      frame.precision !== first.precision
    )
      throw differingFrame(name, firstFrame + index, firstFrame);
    return frame.samples;
  };
  const heldAt = (index: number) => {
    try {
      return samplesAt(index);
    } catch (error) {
      missing = error as Error;
      return undefined;
    }
  };
  const frames = codestreams.length;
  const { columns, rows } = formats[0];
  const components = decodedComponents(formats[0]);
  const count = columns * rows * components;
  const data = new (volumeBufferType(job.target))(count * frames);
  // A claimed High Bit is judged over every frame, so each is kept until all
  // have decoded.
  const ranges =
    claimedShift(formats[0]) > 0
      ? writeFramesAtHighBit(heldFrames(heldAt, frames), formats, data)
      : writeAlignedFrames(heldAt, formats, data, frames);
  const held = ranges.frameRanges.length;
  return {
    data: held < frames ? data.subarray(0, count * held) : data,
    size: [columns, rows, held],
    components,
    ...ranges,
    ...(missing && { missing }),
  };
}
