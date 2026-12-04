import { volumeBufferType, type VolumeBufferName } from '../volume/pixelFormat';
import type { DecodedPixels } from './pixelDecoder';
import {
  decodeNativeFrames,
  type NativeFramesJob,
  type NativePixelFormat,
} from './nativeFrame';

export type FrameShape = Readonly<{
  columns: number;
  rows: number;
  components: number;
  bytesPerSample: number;
}>;

/** Every frame's samples back to back, interleaved by component, little endian. */
export type DecodedFrames = FrameShape &
  Readonly<{
    bytes: Uint8Array;
    /** The bits of each sample the codestream holds, which may not be Bits Stored. */
    precision: number;
  }>;

/** One frame's codestream to its samples, which the caller owns. */
export type FrameCodec = (
  frame: Uint8Array
) => Readonly<{ shape: FrameShape; precision: number; samples: Uint8Array }>;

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

/** What a codec worker returns, with the codestream precision of a codec's frames. */
export type CodecPixels = DecodedPixels & Readonly<{ precision?: number }>;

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

export const differingFrame = (name: string, frame: number, first: number) =>
  new Error(
    `${name} frame ${frame + 1} differs in size or depth from frame ${first + 1}`
  );

/** Decodes a job's encapsulated frames. */
export function decodeEncapsulatedFrames(
  name: string,
  decodeFrame: FrameCodec,
  { frames: codestreams, firstFrame }: Pick<CodecJob, 'frames' | 'firstFrame'>
): DecodedFrames {
  const frames = codestreams.map((frame, index) => {
    try {
      return decodeFrame(frame);
    } catch (error) {
      // The reason goes in the message: a cause does not cross from a worker.
      throw new Error(
        `${name} frame ${firstFrame + index + 1} did not decode: ${reasonOf(error)}`
      );
    }
  });
  const [{ shape, precision, samples }] = frames;
  const mismatch = frames.findIndex(
    (frame) => !sameShape(frame.shape, shape) || frame.precision !== precision
  );
  if (mismatch >= 0)
    throw differingFrame(name, firstFrame + mismatch, firstFrame);
  const bytes = new Uint8Array(samples.length * frames.length);
  frames.forEach((frame, index) =>
    bytes.set(frame.samples, index * samples.length)
  );
  return { bytes, precision, ...shape };
}

const describe = (shape: FrameShape) =>
  `${shape.columns}x${shape.rows}, ${shape.components} samples of ${shape.bytesPerSample * 8} bits`;

function checkShape(name: string, decoded: FrameShape, declared: FrameShape) {
  if (describe(decoded) !== describe(declared))
    throw new Error(
      `${name} frames decode to ${describe(decoded)}; the header declares ${describe(declared)}`
    );
}

/** `formats` with Bits Stored raised to a codestream precision that exceeds it. */
const holding = (formats: readonly NativePixelFormat[], precision: number) =>
  precision > formats[0].bitsStored
    ? formats.map((format) => ({
        ...format,
        bitsStored: precision,
      }))
    : formats;

/**
 * A job's decoded frames finished as native ones, in its target element type,
 * with the codestream precision that jobs of one instance must share.
 */
export function finishCodecFrames(
  name: string,
  job: CodecJob,
  decoded: DecodedFrames
) {
  checkShape(name, decoded, job.shape);
  const pixels = decodeNativeFrames(
    decoded.bytes,
    job.keepsPrecision ? holding(job.formats, decoded.precision) : job.formats,
    volumeBufferType(job.target),
    job.frames.length
  );
  return { ...pixels, precision: decoded.precision };
}
