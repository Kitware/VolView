import type { Instance } from '../instance/readInstance';
import { EXPLICIT_VR_BIG_ENDIAN } from '../metadata/dicomLayout';
import type { DicomDataset } from '../metadata/dicomDataset';
import { getDatasetTag } from '../metadata/datasetAccess';
import { Tags } from '../metadata/dicomTags';
import { readModalityLut, type ModalityLut } from '../metadata/modalityLut';
import { readModalityRescale } from '../metadata/modalityRescale';
import { perFrameGroups } from '../metadata/functionalGroups';
import { numberOr, type Awaitable } from '../utils';
import {
  volumeBufferName,
  volumeBufferType,
  type VolumeBuffer,
  type VolumeBufferConstructor,
  type VolumeBufferName,
} from '../volume/pixelFormat';
import { planesAsInterleaved, ybr422AsYbrFull, ybrFullAsRgb } from './color';
import {
  frameByteLength,
  indexFrames,
  nativeFramesOverrun,
  ONE_SAMPLE_PHOTOMETRICS,
  positiveInteger,
  shapeOf,
  storedPhotometric,
} from './frameIndex';
import { paletteAsRgb, readPalette, type Palette } from './palette';
import {
  frameCount,
  type DecodedPixels,
  type PixelDecoder,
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
  /** As the header gives it; `storedShift` judges whether the words agree. */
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

const number = (dataset: DicomDataset, tag: string) =>
  numberOr(getDatasetTag(dataset, tag), NaN);

const COLOR_AS_RGB = ['RGB', 'YBR_FULL', 'YBR_FULL_422'];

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
    planar: number(dataset, Tags.PlanarConfiguration) === 1,
    bitsAllocated,
    bitsStored: number(dataset, Tags.BitsStored),
    highBit: number(dataset, Tags.HighBit),
    signed: number(dataset, Tags.PixelRepresentation) === 1,
    littleEndian,
    swappedPairs:
      !littleEndian && bitsAllocated < 16 && instance.pixelData?.vr === 'OW',
    ...readModalityRescale(dataset),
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

const declineBits = ({ bitsAllocated, bitsStored }: NativePixelFormat) => {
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
  const { rows, columns, samplesPerPixel, frames } = shapeOf(instance);
  if (![rows, columns, samplesPerPixel].every(positiveInteger))
    return 'its Rows, Columns or Samples per Pixel is not a positive integer';
  // A single frame that runs short still holds its slice's place in a stack.
  const overrun = frames > 1 ? nativeFramesOverrun(instance) : undefined;
  if (overrun !== undefined)
    return `it declares more frames than its Pixel Data holds: ${overrun}`;
  const bits = declineBits(readNativePixelFormat(instance, true));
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
  Array.from(
    {
      length: Math.max(
        1,
        Math.min(frames, perFrameGroups(dataset).length + 1 - first)
      ),
    },
    (_, frame) => ({
      ...format,
      ...readModalityRescale(dataset, first + frame),
    })
  );

/** The format of frame `frame` in formats `frameFormats` gives. */
const formatOf = (formats: readonly NativePixelFormat[], frame: number) =>
  formats[Math.min(frame, formats.length - 1)];

const PLATFORM_LITTLE_ENDIAN =
  new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** Stored words as unsigned integers, viewed in place where alignment allows. */
function storedWords(
  bytes: Uint8Array,
  format: NativePixelFormat,
  count: number
) {
  const { bitsAllocated, littleEndian } = format;
  if (bitsAllocated === 8) return bytes.subarray(0, count);
  const size = bitsAllocated / 8;
  const Words = bitsAllocated === 16 ? Uint16Array : Uint32Array;
  if (littleEndian === PLATFORM_LITTLE_ENDIAN && bytes.byteOffset % size === 0)
    return new Words(bytes.buffer as ArrayBuffer, bytes.byteOffset, count);
  const view = new DataView(bytes.buffer, bytes.byteOffset, count * size);
  const words = new Words(count);
  for (let index = 0; index < count; index += 1)
    words[index] =
      size === 2
        ? view.getUint16(index * 2, littleEndian)
        : view.getUint32(index * 4, littleEndian);
  return words;
}

const allWords = (bytes: Uint8Array, format: NativePixelFormat) =>
  storedWords(
    bytes,
    format,
    Math.floor(bytes.length / (format.bitsAllocated / 8))
  );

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

/**
 * The bits to move each word down so its sample sits in the low bits. A High
 * Bit above Bits Stored - 1 is believed only where no word sets a bit below
 * the samples: a tag that is simply wrong leaves them in the low bits.
 */
function storedShift(bytes: Uint8Array, format: NativePixelFormat) {
  const shift = claimedShift(format);
  if (shift === 0) return 0;
  const below = 2 ** shift - 1;
  for (const word of allWords(bytes, format))
    if ((word & below) !== 0) return 0;
  return shift;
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

/** What masks a word to Bits Stored and sign extends it. */
const storedBits = ({
  bitsAllocated,
  bitsStored,
  signed,
}: NativePixelFormat) => ({
  mask: bitsStored < bitsAllocated ? 2 ** bitsStored - 1 : 0xffffffff,
  signBit: signed ? 2 ** (bitsStored - 1) : Infinity,
  wrap: 2 ** bitsStored,
});

/**
 * `plainSamples` for grayscale without a Modality LUT, the common case, kept
 * free of the general loop's per-pixel lookup and indexing.
 */
function rescaledGray(
  words: ArrayLike<number>,
  samples: VolumeBuffer,
  format: NativePixelFormat
) {
  const { mask, signBit, wrap } = storedBits(format);
  const { rescaleSlope: slope, rescaleIntercept: intercept } = format;
  let low = Infinity;
  let high = -Infinity;
  for (let index = 0; index < samples.length; index += 1) {
    const word = (words[index] & mask) >>> 0;
    const stored = word >= signBit ? word - wrap : word;
    const value = stored * slope + intercept;
    samples[index] = value;
    if (value < low) low = value;
    if (value > high) high = value;
  }
  return [low, high] as [number, number];
}

/**
 * Samples of a grayscale or interleaved RGB frame: masked to Bits Stored,
 * sign extended and, for grayscale, rescaled. `range` is each component's
 * [min, max] before the values are stored in `Target`.
 */
function plainSamples(
  bytes: Uint8Array,
  format: NativePixelFormat,
  Target: VolumeBufferConstructor
) {
  const { rows, columns, samplesPerPixel: components, planar } = format;
  // The Modality LUT module belongs to grayscale; color has no rescale.
  const [slope, intercept] =
    components === 1 ? [format.rescaleSlope, format.rescaleIntercept] : [1, 0];
  const table = components === 1 ? format.modalityLut : undefined;
  const last = table ? table.values.length - 1 : 0;
  const pixels = rows * columns;
  const count = pixels * components;
  const words = storedWords(bytes, format, count);
  const samples = new Target(count);
  if (components === 1 && !table)
    return {
      samples,
      range: [rescaledGray(words, samples, format)],
      components,
    };
  const { mask, signBit, wrap } = storedBits(format);
  const range = Array.from({ length: components }, (_, component) => {
    const first = planar ? component * pixels : component;
    const stride = planar ? 1 : components;
    let low = Infinity;
    let high = -Infinity;
    for (let pixel = 0; pixel < pixels; pixel += 1) {
      // The unsigned shift undoes the sign a full 32 bit mask leaves.
      const word = (words[first + pixel * stride] & mask) >>> 0;
      const stored = word >= signBit ? word - wrap : word;
      // Values outside the table take its first or last entry.
      const value = table
        ? table.values[Math.min(Math.max(stored - table.firstMapped, 0), last)]
        : stored * slope + intercept;
      samples[pixel * components + component] = value;
      if (value < low) low = value;
      if (value > high) high = value;
    }
    return [low, high] as [number, number];
  });
  return { samples, range, components };
}

const asRgb = (format: NativePixelFormat): NativePixelFormat => ({
  ...format,
  photometricInterpretation: 'RGB',
  samplesPerPixel: 3,
  planar: false,
  palette: undefined,
});

/** A PALETTE COLOR frame's stored values, before any lookup. */
const paletteIndexes = (bytes: Uint8Array, format: NativePixelFormat) =>
  plainSamples(
    bytes,
    {
      ...format,
      palette: undefined,
      modalityLut: undefined,
      rescaleSlope: 1,
      rescaleIntercept: 0,
    },
    Int32Array
  ).samples;

/**
 * A frame as grayscale or interleaved RGB samples: YBR color converted, and
 * palette values looked up. Any other frame is returned as it is.
 */
function asPlainFrame(bytes: Uint8Array, format: NativePixelFormat) {
  const { rows, columns, planar, palette } = format;
  const pixels = rows * columns;
  if (format.photometricInterpretation === 'YBR_FULL_422')
    return {
      bytes: ybrFullAsRgb(ybr422AsYbrFull(bytes, pixels)),
      format: asRgb(format),
    };
  if (format.photometricInterpretation === 'YBR_FULL') {
    const stored = bytes.subarray(0, pixels * 3);
    return {
      bytes: ybrFullAsRgb(planar ? planesAsInterleaved(stored, 3, 1) : stored),
      format: asRgb(format),
    };
  }
  if (palette) {
    const rgb = paletteAsRgb(paletteIndexes(bytes, format), palette);
    return {
      bytes: new Uint8Array(rgb.buffer),
      format: {
        ...asRgb(format),
        bitsAllocated: palette.bits,
        bitsStored: palette.bits,
        signed: false,
        littleEndian: PLATFORM_LITTLE_ENDIAN,
      },
    };
  }
  return { bytes, format };
}

/** Samples per pixel a frame of this format decodes to. */
const decodedComponents = (format: NativePixelFormat) =>
  format.palette ? 3 : format.samplesPerPixel;

/** Each pair of bytes exchanged, as 16 bit words change byte order. */
const swapPairs = (bytes: Uint8Array) =>
  Uint8Array.from(bytes, (_, index) => bytes[index ^ 1] ?? 0);

/**
 * Decodes one native frame into interleaved samples of the given element
 * type: grayscale with its modality rescale applied, or RGB. `range` is each
 * component's [min, max] before the values are stored, so a caller can reject
 * values `Target` cannot hold.
 */
export function decodeNativeFrame(
  bytes: Uint8Array,
  stored: NativePixelFormat,
  Target: VolumeBufferConstructor
) {
  const frameLength = frameByteLength(stored);
  if (bytes.length < frameLength)
    throw new Error(
      `A frame needs ${frameLength} bytes of Pixel Data; ${bytes.length} were read`
    );
  const plain = stored.swappedPairs
    ? asPlainFrame(swapPairs(bytes), { ...stored, swappedPairs: false })
    : asPlainFrame(bytes, stored);
  return plainSamples(plain.bytes, plain.format, Target);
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
 * Decodes `frames` back-to-back native frames, in the formats `frameFormats`
 * gives, into one run of samples.
 */
export function decodeNativeFrames(
  bytes: Uint8Array,
  formats: readonly NativePixelFormat[],
  Target: VolumeBufferConstructor,
  frames = formats.length
): DecodedPixels & Readonly<{ data: VolumeBuffer }> {
  const { columns, rows, bitsAllocated, samplesPerPixel } = formats[0];
  // The words pair bytes from the start of Pixel Data, not of each frame.
  if (formats[0].swappedPairs)
    return decodeNativeFrames(
      swapPairs(bytes),
      formats.map((format) => ({ ...format, swappedPairs: false })),
      Target,
      frames
    );
  if (isPacked(bitsAllocated)) {
    const samples = columns * rows * samplesPerPixel * frames;
    const whole = Math.ceil(bitsAllocated / 8) * 8;
    return decodeNativeFrames(
      unpackSamples(bytes, samples, bitsAllocated),
      formats.map((format) => ({
        ...format,
        bitsAllocated: whole,
        littleEndian: PLATFORM_LITTLE_ENDIAN,
      })),
      Target,
      frames
    );
  }
  const frameLength = frameByteLength(formats[0]);
  const stored = bytes.subarray(0, frameLength * frames);
  const shift = storedShift(stored, formats[0]);
  if (shift > 0)
    return decodeNativeFrames(
      shiftedDown(stored, formats[0], shift),
      formats.map(lowAligned),
      Target,
      frames
    );
  const components = decodedComponents(formats[0]);
  const count = columns * rows * components;
  const data = new Target(count * frames);
  const ranges = Array.from({ length: frames }, (_, frame) => {
    const { samples, range } = decodeNativeFrame(
      bytes.subarray(frame * frameLength),
      formatOf(formats, frame),
      Target
    );
    data.set(samples, frame * count);
    return range;
  });
  // Reduced rather than spread: a lone instance can have more frames than a call takes arguments.
  const range = Array.from({ length: components }, (_, component) =>
    ranges.reduce(
      ([low, high], frameRange) =>
        [
          Math.min(low, frameRange[component][0]),
          Math.max(high, frameRange[component][1]),
        ] as const,
      [Infinity, -Infinity] as const
    )
  );
  const frameRanges = ranges.map(
    (frameRange) =>
      [
        Math.min(...frameRange.map(([low]) => low)),
        Math.max(...frameRange.map(([, high]) => high)),
      ] as const
  );
  return {
    data,
    size: [columns, rows, frames],
    components,
    range,
    frameRanges,
  };
}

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
type DecodeSharedFrames = (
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
  decodeShared: DecodeSharedFrames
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

/** Decodes the whole frames `bytes` holds of `run` on the calling thread. */
function decodeFrameRun(
  instance: Instance,
  format: NativePixelFormat,
  run: FrameRun,
  Target: VolumeBufferConstructor
) {
  return (bytes: Uint8Array): DecodedPixels => {
    const { formats, whole, missing } = wholeFrames(
      instance,
      format,
      run,
      bytes
    );
    return {
      ...decodeNativeFrames(bytes, formats, Target, whole),
      missing,
    };
  };
}

/**
 * Decodes an uncompressed instance from ranged reads of whole frames, at
 * least `unitBytes` a read except a member's last, so tiny frames do not each
 * cost a read, a decode and an update.
 */
export const createNativeFrameDecoder = ({
  unitBytes = UNIT_BYTES,
  decodeShared = decodeNativeFramesJob,
}: Readonly<{
  unitBytes?: number;
  decodeShared?: DecodeSharedFrames;
}> = {}): PixelDecoder => ({
  name: 'Native frames',
  plan: (instance, Target) => {
    // An indexed instance's byte order is its syntax's, as here.
    const capability = nativeCapability(
      instance,
      instance.transferSyntaxUid !== EXPLICIT_VR_BIG_ENDIAN
    );
    const shared = sharedBytesUnit(instance, capability, Target, decodeShared);
    if (shared) return shared;
    const index = indexFrames(instance);
    if (index.kind === 'unindexed') return { declined: index.detail };
    if (capability.kind === 'declined') return { declined: capability.reason };
    const { frameLength, frames, start } = index;
    const perUnit = Math.ceil(unitBytes / frameLength);
    return Array.from({ length: Math.ceil(frames / perUnit) }, (_, unit) => {
      const firstFrame = unit * perUnit;
      const count = Math.min(perUnit, frames - firstFrame);
      const from = start + firstFrame * frameLength;
      return {
        firstFrame,
        frames: count,
        range: { start: from, end: from + count * frameLength },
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
