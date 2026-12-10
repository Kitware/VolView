import { findElement, type DicomDataset } from '../metadata/dicomDataset';
import type { Instance } from '../instance/readInstance';
import { datasetNumber, getDatasetText } from '../metadata/datasetAccess';
import { Tags } from '../metadata/dicomTags';
import { frameNumber, perFrameGroups } from '../metadata/functionalGroups';
import { modalityLutBits } from '../metadata/modalityLut';
import { readModalityRescale } from '../metadata/modalityRescale';
import { frameCount } from '../pixels/pixelDecoder';
import { JPEG_2000_SYNTAXES } from '../pixels/decoderTable';
import { lutDataBits, readLutDescriptor } from '../metadata/lutData';
import { highest, lowest } from '../utils';

type IntegerArrayConstructor =
  | typeof Int8Array
  | typeof Uint8Array
  | typeof Int16Array
  | typeof Uint16Array
  | typeof Int32Array
  | typeof Uint32Array;

export type VolumeBufferConstructor =
  | IntegerArrayConstructor
  | typeof Float32Array
  | typeof Float64Array;
export type VolumeBuffer = InstanceType<VolumeBufferConstructor>;

const VOLUME_BUFFER_TYPES = {
  Int8Array,
  Uint8Array,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
} satisfies Record<string, VolumeBufferConstructor>;

/** An element type by name, as a message to a worker carries it. */
export type VolumeBufferName = keyof typeof VOLUME_BUFFER_TYPES;

// Built-in constructors keep their names in a minified build.
export const volumeBufferName = (Target: VolumeBufferConstructor) =>
  Target.name as VolumeBufferName;

export const volumeBufferType = (name: VolumeBufferName) =>
  VOLUME_BUFFER_TYPES[name];

export type ValueRange = { min: number; max: number };
export type Rescale = { rescaleSlope: number; rescaleIntercept: number };

// In the order a range is matched: unsigned before signed, narrow before wide.
const INTEGER_VALUE_RANGES = new Map<IntegerArrayConstructor, ValueRange>([
  [Uint8Array, { min: 0, max: 2 ** 8 - 1 }],
  [Uint16Array, { min: 0, max: 2 ** 16 - 1 }],
  [Uint32Array, { min: 0, max: 2 ** 32 - 1 }],
  [Int8Array, { min: -(2 ** 7), max: 2 ** 7 - 1 }],
  [Int16Array, { min: -(2 ** 15), max: 2 ** 15 - 1 }],
  [Int32Array, { min: -(2 ** 31), max: 2 ** 31 - 1 }],
]);

/**
 * The values `buffer` can hold without wrapping, or undefined if its element
 * type has no fixed integer range to enforce.
 */
export function getBufferValueRange(buffer: ArrayBufferView) {
  return INTEGER_VALUE_RANGES.get(
    buffer.constructor as IntegerArrayConstructor
  );
}

/**
 * The sample depth of a palette color instance, which decodes to RGB: 8 bit
 * pixels take each entry's high byte, as GDCM takes it. Red table data held
 * a byte an entry gives 8 bits whatever the descriptor declares; else the
 * descriptor's bit depth, or 16. Undefined for other instances.
 */
export function paletteSampleBits(metadata: DicomDataset | undefined) {
  if (
    !metadata ||
    getDatasetText(metadata, Tags.PhotometricInterpretation) !== 'PALETTE COLOR'
  )
    return undefined;
  const declared = readLutDescriptor(
    metadata,
    Tags.RedPaletteColorLUTDescriptor
  );
  const dataBits = lutDataBits(
    findElement(metadata, Tags.RedPaletteColorLUTData),
    declared.entries
  );
  const entryBits = dataBits === 8 ? 8 : (declared.bits ?? 16);
  const bitsAllocated = datasetNumber(metadata, Tags.BitsAllocated, 16);
  return Math.min(entryBits === 8 ? 8 : 16, bitsAllocated === 8 ? 8 : 16);
}

/**
 * The samples each pixel decodes to: RGB for a palette, else Samples per
 * Pixel, which reads as 1 when absent or unreadable, as decoding takes it.
 */
export const decodedSamplesPerPixel = (metadata: DicomDataset | undefined) =>
  paletteSampleBits(metadata) !== undefined
    ? 3
    : datasetNumber(metadata, Tags.SamplesPerPixel, 1);

/**
 * The tags that decide what values an instance decodes to: a palette, then a
 * Modality LUT, then the rescale. `bitsStored` stands in for the header's
 * where stored values are kept.
 *
 * A bitsStored of 0 means the tag was absent or unparseable. It is not a DICOM
 * default: BitsStored is Type 1, so a conforming instance always carries one.
 */
export function getPixelFormat(
  metadata: DicomDataset | undefined,
  frameIndex = 0,
  bitsStored = frameNumber(metadata, Tags.BitsStored, frameIndex, 0)
) {
  const valueOf = (tag: string, fallback: number) =>
    frameNumber(metadata, tag, frameIndex, fallback);
  // The Modality LUT module belongs to grayscale; color has no rescale.
  const color = valueOf(Tags.SamplesPerPixel, 1) > 1;
  // A palette or table maps stored values to unsigned entries of its own depth.
  const lookupBits =
    paletteSampleBits(metadata) ??
    (color ? undefined : modalityLutBits(metadata));
  if (lookupBits !== undefined)
    return {
      bitsStored: lookupBits,
      pixelRepresentation: 0,
      rescaleSlope: 1,
      rescaleIntercept: 0,
    };
  return {
    bitsStored,
    pixelRepresentation: valueOf(Tags.PixelRepresentation, 0),
    ...(color
      ? { rescaleSlope: 1, rescaleIntercept: 0 }
      : readModalityRescale(metadata, frameIndex)),
  };
}

type PixelFormat = ReturnType<typeof getPixelFormat>;

/**
 * The values an instance can decode to. Decoders apply RescaleSlope and
 * RescaleIntercept, so this is the range after rescaling.
 *
 * Undefined when BitsStored is missing, since nothing can be derived without it.
 */
export function getRescaledValueRange(format: PixelFormat) {
  const { bitsStored, pixelRepresentation, rescaleSlope, rescaleIntercept } =
    format;
  if (!Number.isInteger(bitsStored) || bitsStored <= 0) return undefined;

  const isSigned = pixelRepresentation === 1;
  const storedMin = isSigned ? -(2 ** (bitsStored - 1)) : 0;
  const storedMax = 2 ** (bitsStored - (isSigned ? 1 : 0)) - 1;
  const a = storedMin * rescaleSlope + rescaleIntercept;
  const b = storedMax * rescaleSlope + rescaleIntercept;

  return { min: Math.min(a, b), max: Math.max(a, b) };
}

const FLOAT32_EXACT_INTEGER = 2 ** 24;
const FLOAT32_RELATIVE_STEP = 2 ** -23;
const FLOAT32_MAX_BITS_STORED = 24;

const magnitude = ({ min, max }: ValueRange) =>
  Math.max(Math.abs(min), Math.abs(max));

const isIntegralRescale = (format: Rescale) =>
  Number.isInteger(format.rescaleSlope) &&
  Number.isInteger(format.rescaleIntercept);

/** Float32 holds every integer up to 2^24 exactly. */
const float32KeepsIntegers = (range: ValueRange) =>
  magnitude(range) <= FLOAT32_EXACT_INTEGER;

/** Float32's spacing near `range` stays below one stored step of `slope`. */
const float32KeepsSteps = (range: ValueRange, slope: number) =>
  slope !== 0 && magnitude(range) * FLOAT32_RELATIVE_STEP < Math.abs(slope);

/**
 * Whether a float32 buffer holds `range` as the rescale requires: integral
 * values exactly, fractional ones with adjacent stored steps kept apart.
 */
export const float32Holds = (range: ValueRange, format: Rescale) =>
  isIntegralRescale(format)
    ? float32KeepsIntegers(range)
    : float32KeepsSteps(range, format.rescaleSlope);

type UsableFormat = { format: PixelFormat; range: ValueRange };

function fractionalBufferType(usable: UsableFormat[]) {
  return usable.every(
    ({ format, range }) =>
      format.bitsStored <= FLOAT32_MAX_BITS_STORED &&
      float32KeepsSteps(range, format.rescaleSlope)
  )
    ? Float32Array
    : Float64Array;
}

function integralBufferType(usable: UsableFormat[]): VolumeBufferConstructor {
  const min = lowest(usable.map(({ range }) => range.min));
  const max = highest(usable.map(({ range }) => range.max));
  const fit = [...INTEGER_VALUE_RANGES].find(
    ([, held]) => min >= held.min && max <= held.max
  );
  const type = fit?.[0] ?? Float64Array;
  const wide = type === Int32Array || type === Uint32Array;
  return wide && float32KeepsIntegers({ min, max }) ? Float32Array : type;
}

/**
 * The element type a volume allocated from instances of these formats holds.
 *
 * An instance whose tags give no finite range is left out of the union and
 * judged on its decoded values by the containment guard instead. With none
 * left, the volume holds Float32.
 */
export function getVolumeBufferType(
  formats: PixelFormat[]
): VolumeBufferConstructor {
  const usable = formats.flatMap((format) => {
    const range = getRescaledValueRange(format);
    return range && Number.isFinite(range.min) && Number.isFinite(range.max)
      ? [{ format, range }]
      : [];
  });
  if (usable.length === 0) return Float32Array;

  // vtk.js uploads only 8/16-bit integer and float32 buffers without converting the whole volume.
  return usable.some(({ format }) => !isIntegralRescale(format))
    ? fractionalBufferType(usable)
    : integralBufferType(usable);
}

/**
 * The frames from `first` that can carry their own per-frame values, of
 * `frames`. Frames past the per-frame groups all read the shared or root tags,
 * so the last index stands for them however many frames the header declares.
 */
export const calibratedFrames = (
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
    (_, frame) => first + frame
  );

/** What allocation reads from one member: its header. */
export type VolumeSource = Pick<Instance, 'dataset' | 'transferSyntaxUid'>;

// The JPEG 2000 decoders keep a codestream precision above Bits Stored, as
// GDCM does, and some writers declare 8 bits stored over a deeper codestream.
export function understatedBits({ dataset, transferSyntaxUid }: VolumeSource) {
  const stored = datasetNumber(dataset, Tags.BitsStored, 0);
  const allocated = datasetNumber(dataset, Tags.BitsAllocated, 0);
  return JPEG_2000_SYNTAXES.has(transferSyntaxUid ?? '') &&
    stored > 0 &&
    stored <= 8 &&
    allocated > 8
    ? { stored, allocated }
    : undefined;
}

/** One format per calibrated frame, since enhanced instances calibrate frames separately. */
export function instancePixelFormats(source: VolumeSource) {
  const { dataset } = source;
  const bitsStored = understatedBits(source)?.allocated;
  return calibratedFrames(dataset, frameCount(dataset)).map((frame) =>
    getPixelFormat(dataset, frame, bitsStored)
  );
}
