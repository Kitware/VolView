import type { VolumeBuffer } from '../volume/pixelFormat';
import type { NativePixelFormat } from './nativeFrame';
import type { Palette } from './palette';

// Reads the stored words of one byte-aligned native frame and writes them as
// samples.

export const PLATFORM_LITTLE_ENDIAN =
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

export const allWords = (bytes: Uint8Array, format: NativePixelFormat) =>
  storedWords(
    bytes,
    format,
    Math.floor(bytes.length / (format.bitsAllocated / 8))
  );

/** What masks a word to Bits Stored and sign extends it. */
const storedBits = ({ bitsStored, signed }: NativePixelFormat) => ({
  mask: bitsStored < 32 ? 2 ** bitsStored - 1 : 0xffffffff,
  signBit: signed ? 2 ** (bitsStored - 1) : Infinity,
  wrap: 2 ** bitsStored,
});

/**
 * Whether each word already is its sample's value, in the samples' own
 * type: unsigned, every allocated bit stored, and no rescale or lookup.
 */
const wordsAreSamples = (
  words: ArrayLike<number>,
  samples: VolumeBuffer,
  format: NativePixelFormat
) =>
  !format.signed &&
  format.bitsStored === format.bitsAllocated &&
  format.rescaleSlope === 1 &&
  format.rescaleIntercept === 0 &&
  format.modalityLut === undefined &&
  words.constructor === samples.constructor;

/** The [min, max] of `samples`. */
function sampleRange(samples: ArrayLike<number>) {
  // Made before the loop: a loop optimized while it runs keeps deoptimizing
  // at code after it that has not run yet.
  const range: [number, number] = [Infinity, -Infinity];
  let low = Infinity;
  let high = -Infinity;
  for (let index = 0; index < samples.length; index += 1) {
    const value = samples[index];
    if (value < low) low = value;
    if (value > high) high = value;
  }
  range[0] = low;
  range[1] = high;
  return range;
}

/** Each channel's [min, max] of interleaved RGB samples, in one pass. */
function rgbRanges(samples: ArrayLike<number>) {
  // Made before the loop, as in `sampleRange`.
  const ranges: [number, number][] = [
    [Infinity, -Infinity],
    [Infinity, -Infinity],
    [Infinity, -Infinity],
  ];
  let [r0, r1, g0, g1, b0, b1] = [
    Infinity,
    -Infinity,
    Infinity,
    -Infinity,
    Infinity,
    -Infinity,
  ];
  for (let index = 0; index < samples.length; index += 3) {
    const [r, g, b] = [samples[index], samples[index + 1], samples[index + 2]];
    if (r < r0) r0 = r;
    if (r > r1) r1 = r;
    if (g < g0) g0 = g;
    if (g > g1) g1 = g;
    if (b < b0) b0 = b;
    if (b > b1) b1 = b;
  }
  ranges[0][0] = r0;
  ranges[0][1] = r1;
  ranges[1][0] = g0;
  ranges[1][1] = g1;
  ranges[2][0] = b0;
  ranges[2][1] = b1;
  return ranges;
}

/** Three color planes stored one after another, interleaved into `samples`. */
function interleavePlanes(
  words: ArrayLike<number>,
  samples: VolumeBuffer,
  pixels: number
) {
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    samples[pixel * 3] = words[pixel];
    samples[pixel * 3 + 1] = words[pixels + pixel];
    samples[pixel * 3 + 2] = words[2 * pixels + pixel];
  }
}

/**
 * Writes `count` words, from `from` a `wordStep` apart, into `samples` from
 * `to` a `step` apart: masked to Bits Stored, sign extended and rescaled.
 * Returns their [min, max] before they are stored. Signed and unsigned words
 * loop apart, which keeps each loop free of a per-sample branch.
 */
function storedValues(
  words: ArrayLike<number>,
  samples: VolumeBuffer,
  format: NativePixelFormat,
  {
    from,
    wordStep,
    to,
    step,
    count,
  }: Readonly<Record<'from' | 'wordStep' | 'to' | 'step' | 'count', number>>
) {
  const { bitsStored, signed } = format;
  const { rescaleSlope: slope, rescaleIntercept: intercept } = format;
  const { mask } = storedBits(format);
  // Shifting the top stored bit to bit 31 and back masks and sign extends.
  const shift = 32 - bitsStored;
  // Made before the loops, as in `sampleRange`.
  const range: [number, number] = [Infinity, -Infinity];
  let low = Infinity;
  let high = -Infinity;
  if (signed)
    for (let index = 0; index < count; index += 1) {
      const stored = (words[from + index * wordStep] << shift) >> shift;
      const value = stored * slope + intercept;
      samples[to + index * step] = value;
      if (value < low) low = value;
      if (value > high) high = value;
    }
  else
    for (let index = 0; index < count; index += 1) {
      // The unsigned shift undoes the sign a full 32 bit mask leaves.
      const stored = (words[from + index * wordStep] & mask) >>> 0;
      const value = stored * slope + intercept;
      samples[to + index * step] = value;
      if (value < low) low = value;
      if (value > high) high = value;
    }
  range[0] = low;
  range[1] = high;
  return range;
}

/** `plainSamples` for grayscale through a Modality LUT. */
function lookedUpGray(
  words: ArrayLike<number>,
  samples: VolumeBuffer,
  format: NativePixelFormat,
  { values, firstMapped }: NonNullable<NativePixelFormat['modalityLut']>
) {
  const { mask, signBit, wrap } = storedBits(format);
  const last = values.length - 1;
  let low = Infinity;
  let high = -Infinity;
  for (let index = 0; index < samples.length; index += 1) {
    const word = (words[index] & mask) >>> 0;
    const stored = word >= signBit ? word - wrap : word;
    // Values outside the table take its first or last entry.
    const value = values[Math.min(Math.max(stored - firstMapped, 0), last)];
    samples[index] = value;
    if (value < low) low = value;
    if (value > high) high = value;
  }
  return [low, high] as [number, number];
}

/**
 * Writes a grayscale or RGB frame into `samples`, interleaved: masked to Bits
 * Stored, sign extended and rescaled, or for grayscale with a Modality LUT
 * looked up. Returns each component's [min, max] before the values are
 * stored.
 */
export function plainSamples(
  bytes: Uint8Array,
  format: NativePixelFormat,
  samples: VolumeBuffer
) {
  const { rows, columns, samplesPerPixel: components, planar } = format;
  const pixels = rows * columns;
  // The paths below hold for one gray or three color samples filling `samples`.
  if (components !== 1 && components !== 3)
    throw new Error(`Cannot write ${components} samples per pixel`);
  if (samples.length !== pixels * components)
    throw new Error(`Expected room for ${pixels * components} samples`);
  const words = storedWords(bytes, format, pixels * components);
  const table = format.modalityLut;
  if (table) return [lookedUpGray(words, samples, format, table)];
  const layered = planar && components > 1;
  if (wordsAreSamples(words, samples, format)) {
    if (layered) interleavePlanes(words, samples, pixels);
    else samples.set(words as Uint8Array);
    return components === 1 ? [sampleRange(samples)] : rgbRanges(samples);
  }
  return Array.from({ length: components }, (_, component) =>
    storedValues(words, samples, format, {
      from: layered ? component * pixels : component,
      wordStep: layered ? 1 : components,
      to: component,
      step: components,
      count: pixels,
    })
  );
}

/**
 * Writes a PALETTE COLOR frame into `samples` as interleaved RGB: each stored
 * value masked to Bits Stored, sign extended and looked up in `palette`'s
 * three tables. Values before the first mapped take each table's first entry
 * and values past a table its last. Returns each channel's [min, max].
 */
export function paletteSamples(
  bytes: Uint8Array,
  format: NativePixelFormat,
  { firstMapped, tables: [red, green, blue] }: Palette,
  samples: VolumeBuffer
) {
  const pixels = format.rows * format.columns;
  const words = storedWords(bytes, format, pixels);
  const { mask, signBit, wrap } = storedBits(format);
  const lastRed = red.length - 1;
  const lastGreen = green.length - 1;
  const lastBlue = blue.length - 1;
  const ranges = [
    [Infinity, -Infinity],
    [Infinity, -Infinity],
    [Infinity, -Infinity],
  ] as [number, number][];
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const word = (words[pixel] & mask) >>> 0;
    const entry = (word >= signBit ? word - wrap : word) - firstMapped;
    const r = red[Math.min(Math.max(entry, 0), lastRed)];
    const g = green[Math.min(Math.max(entry, 0), lastGreen)];
    const b = blue[Math.min(Math.max(entry, 0), lastBlue)];
    samples[pixel * 3] = r;
    samples[pixel * 3 + 1] = g;
    samples[pixel * 3 + 2] = b;
    if (r < ranges[0][0]) ranges[0][0] = r;
    if (r > ranges[0][1]) ranges[0][1] = r;
    if (g < ranges[1][0]) ranges[1][0] = g;
    if (g > ranges[1][1]) ranges[1][1] = g;
    if (b < ranges[2][0]) ranges[2][0] = b;
    if (b > ranges[2][1]) ranges[2][1] = b;
  }
  return ranges;
}

/**
 * Where a YBR frame keeps each pixel's samples. With `group` the pixel's
 * index shifted right by `shift`, Y is at `yStep * group + (pixel & odd)` and
 * Cb and Cr at `cbAt` and `crAt` plus `chromaStep * group`. YBR_FULL_422
 * stores each pair of pixels as Y, Y, Cb, Cr.
 */
function ybrLayout({
  photometricInterpretation,
  planar,
  rows,
  columns,
}: NativePixelFormat) {
  if (photometricInterpretation === 'YBR_FULL_422')
    return { shift: 1, odd: 1, yStep: 4, chromaStep: 4, cbAt: 2, crAt: 3 };
  const pixels = rows * columns;
  return planar
    ? {
        shift: 0,
        odd: 0,
        yStep: 1,
        chromaStep: 1,
        cbAt: pixels,
        crAt: pixels * 2,
      }
    : { shift: 0, odd: 0, yStep: 3, chromaStep: 3, cbAt: 1, crAt: 2 };
}

/**
 * Writes a YBR_FULL or YBR_FULL_422 frame of 8 bit samples into `samples` as
 * interleaved RGB, converting as ITU-R BT.601 defines full range YCbCr. As
 * pydicom converts, each sample is masked to Bits Stored and sign extended
 * first, and each color is rounded half up and clamped to 0 to 255; a signed
 * frame keeps its colors as signed bytes, as pydicom's cast back to the
 * stored type does. Returns each channel's [min, max].
 */
export function ybrSamples(
  bytes: Uint8Array,
  format: NativePixelFormat,
  samples: VolumeBuffer
) {
  const pixels = format.rows * format.columns;
  const { shift, odd, yStep, chromaStep, cbAt, crAt } = ybrLayout(format);
  const { mask, signBit, wrap } = storedBits(format);
  const read = (at: number) => {
    const word = bytes[at] & mask;
    return word >= signBit ? word - wrap : word;
  };
  const signedFrom = format.signed ? 128 : 256;
  const color = (value: number) => {
    // Truncating a value below 0 gives at most 0, which clamps as its floor does.
    const truncated = (value + 0.5) | 0;
    const rounded = truncated < 0 ? 0 : truncated > 255 ? 255 : truncated;
    return rounded >= signedFrom ? rounded - 256 : rounded;
  };
  let [r0, r1, g0, g1, b0, b1] = [
    Infinity,
    -Infinity,
    Infinity,
    -Infinity,
    Infinity,
    -Infinity,
  ];
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const group = pixel >> shift;
    const y = read(yStep * group + (pixel & odd));
    const cb = read(cbAt + chromaStep * group) - 128;
    const cr = read(crAt + chromaStep * group) - 128;
    const r = color(y + 1.402 * cr);
    const g = color(y - 0.344136 * cb - 0.714136 * cr);
    const b = color(y + 1.772 * cb);
    samples[pixel * 3] = r;
    samples[pixel * 3 + 1] = g;
    samples[pixel * 3 + 2] = b;
    if (r < r0) r0 = r;
    if (r > r1) r1 = r;
    if (g < g0) g0 = g;
    if (g > g1) g1 = g;
    if (b < b0) b0 = b;
    if (b > b1) b1 = b;
  }
  return [
    [r0, r1],
    [g0, g1],
    [b0, b1],
  ] as [number, number][];
}
