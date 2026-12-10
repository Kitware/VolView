import type { Instance } from '../instance/readInstance';
import { EXPLICIT_VR_BIG_ENDIAN } from '../metadata/dicomLayout';
import type { DicomDataset } from '../metadata/dicomDataset';
import { datasetNumber } from '../metadata/datasetAccess';
import { Tags } from '../metadata/dicomTags';
import { readModalityLut, type ModalityLut } from '../metadata/modalityLut';
import { highest, lowest, type Awaitable } from '../utils';
import {
  calibratedFrames,
  getPixelFormat,
  volumeBufferName,
  volumeBufferType,
  type VolumeBuffer,
  type VolumeBufferConstructor,
  type VolumeBufferName,
} from '../volume/pixelFormat';
import {
  frameByteLength,
  indexFrames,
  ONE_SAMPLE_PHOTOMETRICS,
  positiveInteger,
  shapeOf,
  storedPhotometric,
} from './frameIndex';
import {
  allWords,
  paletteSamples,
  plainSamples,
  PLATFORM_LITTLE_ENDIAN,
  ybrSamples,
} from './frameSamples';
import { readPalette, type Palette } from './palette';
import {
  frameCount,
  type DecodedPixels,
  type DecodeUnit,
  type PixelDecoder,
  type PlanOptions,
} from './pixelDecoder';

/** What decides how one native frame's bytes become samples. */
export type NativePixelFormat = Readonly<{
  rows: number;
  columns: number;
  samplesPerPixel: number;
  photometricInterpretation: string;
  /** Color planes stored one after another rather than interleaved. */
  planar: boolean;
  bitsAllocated: number;
  bitsStored: number;
  /** As the header gives it; `writeFramesAtHighBit` judges whether the words agree. */
  highBit: number;
  signed: boolean;
  littleEndian: boolean;
  /** Samples of under 16 bits held in 16 bit words, which a big endian file swaps. */
  swappedPairs?: boolean;
  /** The first frame's; `frameFormats` gives each frame its own. */
  rescaleSlope: number;
  rescaleIntercept: number;
  /** The lookup that gives PALETTE COLOR values their color. */
  palette?: Palette;
  /** The table grayscale values go through in place of the rescale. */
  modalityLut?: ModalityLut;
}>;

type NativeCapability =
  | Readonly<{ kind: 'native'; format: NativePixelFormat }>
  | Readonly<{ kind: 'declined'; reason: string }>;

const YBR_AS_RGB = ['YBR_FULL', 'YBR_FULL_422'];
const COLOR_AS_RGB = ['RGB', ...YBR_AS_RGB];

const rescaleOf = (dataset: DicomDataset, frame = 0) => {
  const { rescaleSlope, rescaleIntercept } = getPixelFormat(dataset, frame);
  return { rescaleSlope, rescaleIntercept };
};

/** The header's pixel description, read without judging it. */
function readNativePixelFormat(
  instance: Instance,
  littleEndian: boolean
): NativePixelFormat {
  const { dataset } = instance;
  const { rows, columns, samplesPerPixel, bitsAllocated } = shapeOf(instance);
  return {
    rows,
    columns,
    samplesPerPixel,
    photometricInterpretation: storedPhotometric(instance),
    planar: datasetNumber(dataset, Tags.PlanarConfiguration) === 1,
    bitsAllocated,
    bitsStored: datasetNumber(dataset, Tags.BitsStored),
    highBit: datasetNumber(dataset, Tags.HighBit),
    signed: datasetNumber(dataset, Tags.PixelRepresentation) === 1,
    littleEndian,
    swappedPairs:
      !littleEndian && bitsAllocated < 16 && instance.pixelData?.vr === 'OW',
    ...rescaleOf(dataset),
  };
}

const declinePhotometric = (format: NativePixelFormat) => {
  const { samplesPerPixel, photometricInterpretation, bitsAllocated } = format;
  const accepted =
    samplesPerPixel === 1
      ? ONE_SAMPLE_PHOTOMETRICS.includes(photometricInterpretation)
      : samplesPerPixel === 3 &&
        COLOR_AS_RGB.includes(photometricInterpretation);
  if (!accepted)
    return `${photometricInterpretation || 'Unknown'} photometric interpretation with ${samplesPerPixel} samples per pixel`;
  return photometricInterpretation.startsWith('YBR') && bitsAllocated !== 8
    ? `${photometricInterpretation} samples of ${bitsAllocated} bits`
    : undefined;
};

// NaN stands for an absent or unparseable value.
const describeBits = (name: string, value: number) =>
  Number.isNaN(value) ? `no readable ${name}` : `${name} ${value}`;

const declineBits = ({
  bitsAllocated,
  bitsStored,
}: Pick<NativePixelFormat, 'bitsAllocated' | 'bitsStored'>) => {
  if (![1, 8, 12, 16, 32].includes(bitsAllocated))
    return describeBits('Bits Allocated', bitsAllocated);
  const valid =
    Number.isInteger(bitsStored) &&
    bitsStored >= 1 &&
    bitsStored <= bitsAllocated;
  return valid ? undefined : describeBits('Bits Stored', bitsStored);
};

/**
 * Why no decoder could load this header, or undefined. Every decoder judges
 * the header's bit depths; photometric support differs per decoder, so it is
 * left to the plan.
 */
export function headerRefusal(instance: Instance) {
  const { rows, columns, samplesPerPixel, bitsAllocated } = shapeOf(instance);
  if (![rows, columns, samplesPerPixel].every(positiveInteger))
    return 'its Rows, Columns or Samples per Pixel is not a positive integer';
  const bits = declineBits({
    bitsAllocated,
    bitsStored: datasetNumber(instance.dataset, Tags.BitsStored),
  });
  return bits === undefined
    ? undefined
    : `its pixels cannot be decoded (${bits})`;
}

const declineFormat = (format: NativePixelFormat) =>
  declinePhotometric(format) ?? declineBits(format);

/**
 * Whether these samples can be decoded here. `decodedAs` gives the format of
 * the samples a codec hands back where it differs from the header's.
 */
export function nativeCapability(
  instance: Instance,
  littleEndian: boolean,
  decodedAs = (format: NativePixelFormat) => format
): NativeCapability {
  const format = decodedAs(readNativePixelFormat(instance, littleEndian));
  const reason = declineFormat(format);
  if (reason) return { kind: 'declined', reason };
  if (format.samplesPerPixel > 1) return { kind: 'native', format };
  if (format.photometricInterpretation !== 'PALETTE COLOR') {
    const modalityLut = readModalityLut(instance.dataset, littleEndian);
    return { kind: 'native', format: { ...format, modalityLut } };
  }
  const palette = readPalette(instance.dataset, littleEndian);
  return 'missing' in palette
    ? { kind: 'declined', reason: palette.missing }
    : { kind: 'native', format: { ...format, palette } };
}

/**
 * `format` with the modality rescale each of `frames` frames from `first`
 * declares. Frames past the per-frame groups share one rescale, so the list
 * ends there and its last format stands for every later frame.
 */
export const frameFormats = (
  format: NativePixelFormat,
  dataset: DicomDataset,
  frames: number,
  first = 0
) =>
  calibratedFrames(dataset, frames, first).map((frame) => ({
    ...format,
    ...rescaleOf(dataset, frame),
  }));

/** The format of frame `frame` in formats `frameFormats` gives. */
const formatOf = (formats: readonly NativePixelFormat[], frame: number) =>
  formats[Math.min(frame, formats.length - 1)];

/** The bits a High Bit above Bits Stored - 1 places samples above the low bits. */
export function claimedShift({
  highBit,
  bitsStored,
  bitsAllocated,
}: NativePixelFormat) {
  const shift = highBit + 1 - bitsStored;
  // Also 0 for a missing High Bit, which reads as NaN.
  return shift > 0 && highBit < bitsAllocated ? shift : 0;
}

/** Whether no word sets a bit below the samples `format`'s High Bit places. */
function wordsAgree(bytes: Uint8Array, format: NativePixelFormat) {
  const below = 2 ** claimedShift(format) - 1;
  for (const word of allWords(bytes, format))
    if ((word & below) !== 0) return false;
  return true;
}

/** Each whole word moved down `shift` bits, as `lowAligned` reads them. */
const shiftedDown = (
  bytes: Uint8Array,
  format: NativePixelFormat,
  shift: number
) =>
  new Uint8Array(allWords(bytes, format).map((word) => word >>> shift).buffer);

const lowAligned = (format: NativePixelFormat) => ({
  ...format,
  highBit: format.bitsStored - 1,
  littleEndian: PLATFORM_LITTLE_ENDIAN,
});

/** Samples per pixel a frame of this format decodes to. */
export const decodedComponents = (format: NativePixelFormat) =>
  format.palette ? 3 : format.samplesPerPixel;

/** Each pair of bytes exchanged, as 16 bit words change byte order. */
function swapPairs(bytes: Uint8Array) {
  const swapped = new Uint8Array(bytes.length);
  for (let index = 0; index < bytes.length; index += 1)
    swapped[index] = bytes[index ^ 1] ?? 0;
  return swapped;
}

/**
 * Writes one byte-aligned, unswapped native frame into `samples` as
 * grayscale with its modality rescale applied, or interleaved RGB. Returns
 * each component's [min, max] before the values are stored, so a caller can
 * reject values the buffer cannot hold.
 */
function decodeAlignedFrame(
  bytes: Uint8Array,
  stored: NativePixelFormat,
  samples: VolumeBuffer
) {
  const frameLength = frameByteLength(stored);
  if (bytes.length < frameLength)
    throw new Error(
      `A frame needs ${frameLength} bytes of Pixel Data; ${bytes.length} were read`
    );
  if (stored.palette)
    return paletteSamples(bytes, stored, stored.palette, samples);
  if (YBR_AS_RGB.includes(stored.photometricInterpretation))
    return ybrSamples(bytes, stored, samples);
  return plainSamples(bytes, stored, samples);
}

/** The `bits` bits from bit `start` of bytes packed lowest bit first. */
export function packedSample(
  bytes: ArrayLike<number>,
  start: number,
  bits: number
) {
  let word = 0;
  for (let bit = 0; bit < bits; bit += 1) {
    // Division, not 32 bit operators: positions run past 2^31.
    const at = start + bit;
    word |= ((bytes[Math.floor(at / 8)] >> (at % 8)) & 1) << bit;
  }
  return word;
}

/**
 * Samples packed end to end with no padding, lowest bit first, as whole
 * little endian words. Frames of such samples share bytes at their boundaries.
 */
function unpackSamples(bytes: Uint8Array, count: number, bits: number) {
  if (bytes.length * 8 < count * bits)
    throw new Error(
      `Pixel Data holds ${bytes.length * 8} bits; its frames need ${count * bits}`
    );
  const words = bits <= 8 ? new Uint8Array(count) : new Uint16Array(count);
  for (let index = 0; index < count; index += 1)
    words[index] = packedSample(bytes, index * bits, bits);
  return new Uint8Array(words.buffer);
}

const isPacked = (bitsAllocated: number) => bitsAllocated % 8 !== 0;

/**
 * `frames` back-to-back frames as whole-byte, unswapped samples, with the
 * formats that now describe them: byte pairs swapped back and packed samples
 * unpacked.
 */
function alignedFrames(
  bytes: Uint8Array,
  formats: readonly NativePixelFormat[],
  frames: number
) {
  let aligned = { bytes, formats };
  // The words pair bytes from the start of Pixel Data, not of each frame.
  if (formats[0].swappedPairs)
    aligned = {
      bytes: swapPairs(bytes),
      formats: formats.map((format) => ({ ...format, swappedPairs: false })),
    };
  const { columns, rows, bitsAllocated, samplesPerPixel } = formats[0];
  if (isPacked(bitsAllocated)) {
    const samples = columns * rows * samplesPerPixel * frames;
    const whole = Math.ceil(bitsAllocated / 8) * 8;
    aligned = {
      bytes: unpackSamples(aligned.bytes, samples, bitsAllocated),
      formats: aligned.formats.map((format) => ({
        ...format,
        bitsAllocated: whole,
        littleEndian: PLATFORM_LITTLE_ENDIAN,
      })),
    };
  }
  return aligned;
}

/** One frame's [min, max] per component. */
type ComponentRanges = ReadonlyArray<readonly [number, number]>;

/** The `range` and `frameRanges` of a run of frames, from each frame's component ranges. */
function runRanges(frames: readonly ComponentRanges[]) {
  const components = frames[0]?.length ?? 0;
  const range = Array.from(
    { length: components },
    (_, component) =>
      [
        lowest(frames.map((frameRange) => frameRange[component][0])),
        highest(frames.map((frameRange) => frameRange[component][1])),
      ] as const
  );
  const frameRanges = frames.map(
    (frameRange) =>
      [
        lowest(frameRange.map(([low]) => low)),
        highest(frameRange.map(([, high]) => high)),
      ] as const
  );
  return { range, frameRanges };
}

/**
 * Writes up to `frames` aligned frames into `data` one after another, frame
 * `frame` read from `frameAt(frame)` in its format of `formats`, as
 * `frameFormats` gives them, and stops before a frame `frameAt` does not
 * give. Returns the ranges `DecodedPixels` reports, one a frame written.
 */
export function writeAlignedFrames(
  frameAt: (frame: number) => Uint8Array | undefined,
  formats: readonly NativePixelFormat[],
  data: VolumeBuffer,
  frames: number
) {
  const { columns, rows } = formats[0];
  const count = columns * rows * decodedComponents(formats[0]);
  const written: ComponentRanges[] = [];
  for (let frame = 0; frame < frames; frame += 1) {
    const bytes = frameAt(frame);
    if (!bytes) break;
    written.push(
      decodeAlignedFrame(
        bytes,
        formatOf(formats, frame),
        data.subarray(frame * count, (frame + 1) * count)
      )
    );
  }
  return runRanges(written);
}

/**
 * Writes whole-byte, unswapped frames into `data` as `writeAlignedFrames`
 * does, first moving each word down so its sample sits in the low bits. A
 * High Bit above Bits Stored - 1 is believed only where no word of any frame
 * sets a bit below the samples: a tag that is simply wrong leaves them in the
 * low bits.
 */
export function writeFramesAtHighBit(
  frames: readonly Uint8Array[],
  formats: readonly NativePixelFormat[],
  data: VolumeBuffer
) {
  const [first] = formats;
  const claimed = claimedShift(first);
  const shift =
    claimed > 0 && frames.every((frame) => wordsAgree(frame, first))
      ? claimed
      : 0;
  return writeAlignedFrames(
    shift > 0
      ? (frame) => shiftedDown(frames[frame], first, shift)
      : (frame) => frames[frame],
    shift > 0 ? formats.map(lowAligned) : formats,
    data,
    frames.length
  );
}

/** Where a run of `count` samples is decoded to. */
type SampleRun = (count: number) => VolumeBuffer;

/** Decodes `frames` back-to-back native frames into the run `samples` gives. */
function decodeFrames(
  bytes: Uint8Array,
  formats: readonly NativePixelFormat[],
  frames: number,
  samples: SampleRun
): DecodedPixels {
  const { columns, rows } = formats[0];
  const components = decodedComponents(formats[0]);
  const aligned = alignedFrames(bytes, formats, frames);
  const frameLength = frameByteLength(aligned.formats[0]);
  const data = samples(columns * rows * components * frames);
  const { range, frameRanges } = writeFramesAtHighBit(
    Array.from({ length: frames }, (_, frame) =>
      aligned.bytes.subarray(frame * frameLength, (frame + 1) * frameLength)
    ),
    aligned.formats,
    data
  );
  return {
    data,
    size: [columns, rows, frames],
    components,
    range,
    frameRanges,
  };
}

/**
 * Decodes `frames` back-to-back native frames, in the formats `frameFormats`
 * gives, into one run of samples.
 */
export const decodeNativeFrames = (
  bytes: Uint8Array,
  formats: readonly NativePixelFormat[],
  Target: VolumeBufferConstructor,
  frames = formats.length
) => decodeFrames(bytes, formats, frames, (count) => new Target(count));

/** Back-to-back frames as `decodeNativeFrames` takes them, in a form a worker can be sent. */
export type NativeFramesJob = Readonly<{
  value: Uint8Array;
  formats: readonly NativePixelFormat[];
  frameCount: number;
  target: VolumeBufferName;
}>;

export const decodeNativeFramesJob = (job: NativeFramesJob) =>
  decodeNativeFrames(
    job.value,
    job.formats,
    volumeBufferType(job.target),
    job.frameCount
  );

/** Decodes the frames of a unit that covers a whole instance. */
export type DecodeNativeFramesJob = (
  job: NativeFramesJob,
  signal: AbortSignal
) => Awaitable<DecodedPixels>;

type FrameRun = Readonly<{
  firstFrame: number;
  frames: number;
  frameLength: number;
}>;

/**
 * The whole frames `bytes` holds of `run`, in their formats. Bytes that run
 * out first give the frames they hold, and say why the rest are missing.
 */
function wholeFrames(
  instance: Instance,
  format: NativePixelFormat,
  run: FrameRun,
  bytes: Uint8Array
) {
  const { firstFrame, frames, frameLength } = run;
  // A lone last byte of swapped pairs is missing its partner.
  const usable = format.swappedPairs
    ? bytes.length - (bytes.length % 2)
    : bytes.length;
  const whole = Math.min(frames, Math.floor(usable / frameLength));
  const missing =
    whole < frames
      ? new Error(
          `A frame needs ${frameLength} bytes of Pixel Data; ${usable - whole * frameLength} were read`
        )
      : undefined;
  if (missing !== undefined && whole === 0) throw missing;
  const formats = frameFormats(format, instance.dataset, whole, firstFrame);
  return { formats, whole, missing };
}

/**
 * The one unit that reads every frame of an instance whose frames share
 * bytes or 16 bit words at their boundaries (samples packed across bytes, and
 * big endian byte pairs in frames of odd length), or whose High Bit every
 * word must agree with. Undefined for any other. `decodeShared` decodes it,
 * since a pass over every word can stall the calling thread.
 */
function sharedBytesUnit(
  instance: Instance,
  capability: NativeCapability,
  Target: VolumeBufferConstructor,
  decodeShared: DecodeNativeFramesJob
) {
  const { pixelData, dataset } = instance;
  if (pixelData?.length === undefined || pixelData.length === 0)
    return undefined;
  const packed = isPacked(shapeOf(instance).bitsAllocated);
  if (capability.kind === 'declined')
    return packed ? { declined: capability.reason } : undefined;
  const { format } = capability;
  const oddPairs = format.swappedPairs && frameByteLength(format) % 2 === 1;
  if (!packed && !oddPairs && claimedShift(format) === 0) return undefined;
  const frames = frameCount(dataset);
  const start = pixelData.valueOffset;
  const run = { firstFrame: 0, frames, frameLength: frameByteLength(format) };
  const target = volumeBufferName(Target);
  return [
    {
      firstFrame: 0,
      frames,
      range: { start, end: start + pixelData.length },
      decode: async (bytes: Uint8Array, signal: AbortSignal) => {
        const { formats, whole, missing } = wholeFrames(
          instance,
          format,
          run,
          bytes
        );
        const job = { value: bytes, formats, frameCount: whole, target };
        return { ...(await decodeShared(job, signal)), missing };
      },
    },
  ];
}

/** Uncompressed units read whole frames, this many bytes or more except a member's last. */
const UNIT_BYTES = 64 * 1024;

/** The start of `into` when it is of type `Target` and long enough, else a new buffer. */
const intoOrNew =
  (Target: VolumeBufferConstructor, into?: VolumeBuffer): SampleRun =>
  (count) =>
    into?.constructor === Target && into.length >= count
      ? into.subarray(0, count)
      : new Target(count);

/**
 * Decodes the whole frames `bytes` holds of `run` on the calling thread, into
 * the unit's `into` where it can.
 */
function decodeFrameRun(
  instance: Instance,
  format: NativePixelFormat,
  run: FrameRun,
  Target: VolumeBufferConstructor
): DecodeUnit['decode'] {
  return (bytes, _signal, into) => {
    const { formats, whole, missing } = wholeFrames(
      instance,
      format,
      run,
      bytes
    );
    return {
      ...decodeFrames(bytes, formats, whole, intoOrNew(Target, into)),
      missing,
    };
  };
}

/** The frames a unit holds: `options.framesPerUnit` where given, else `fallback`. */
export const framesPerUnit = (
  options: PlanOptions | undefined,
  fallback: number
) => Math.max(1, Math.floor(options?.framesPerUnit ?? fallback));

/**
 * Decodes an uncompressed instance from ranged reads of whole frames, at
 * least `unitBytes` a read except a member's last, so tiny frames do not each
 * cost a read, a decode and an update. A caller's `framesPerUnit` sets the
 * frames a read holds instead.
 */
export const createNativeFrameDecoder = ({
  unitBytes = UNIT_BYTES,
  decodeShared = decodeNativeFramesJob,
}: Readonly<{
  unitBytes?: number;
  decodeShared?: DecodeNativeFramesJob;
}> = {}): PixelDecoder => ({
  name: 'Native frames',
  plan: (instance, Target, options) => {
    const capability = nativeCapability(
      instance,
      instance.transferSyntaxUid !== EXPLICIT_VR_BIG_ENDIAN
    );
    const shared = sharedBytesUnit(instance, capability, Target, decodeShared);
    if (shared) return shared;
    const index = indexFrames(instance);
    if (index.kind === 'unindexed') return { declined: index.detail };
    if (capability.kind === 'declined') return { declined: capability.reason };
    const { frameLength, frames, start, end } = index;
    const perUnit = framesPerUnit(options, Math.ceil(unitBytes / frameLength));
    // Frames past the element's last byte join the last unit that reads
    // bytes, which decodes the frames it holds and fails the rest.
    const held = Math.min(frames, Math.ceil((end - start) / frameLength));
    const units = Math.ceil(held / perUnit);
    return Array.from({ length: units }, (_, unit) => {
      const firstFrame = unit * perUnit;
      const count = unit === units - 1 ? frames - firstFrame : perUnit;
      const from = start + firstFrame * frameLength;
      return {
        firstFrame,
        frames: count,
        range: { start: from, end: Math.min(from + count * frameLength, end) },
        decode: decodeFrameRun(
          instance,
          capability.format,
          { firstFrame, frames: count, frameLength },
          Target
        ),
      };
    });
  },
});
