// How a clip's decoded samples show as 8 bit RGB. The mapping comes from the
// header alone, so it is the same for every frame and playback does not
// flicker as frame contents change.

import type { Instance } from '@/src/dicom/core/instance/readInstance';
import { isMonochrome1 } from '@/src/dicom/core/metadata/datasetAccess';
import type { DecodedPixels } from '@/src/dicom/core/pixels/pixelDecoder';
import { cachedBy } from '@/src/dicom/core/utils';
import {
  getPixelFormat,
  getRescaledValueRange,
  type ValueRange,
} from '@/src/dicom/core/volume/pixelFormat';

export type ClipDisplay = Readonly<{
  /** The values gray samples can take, which show from black to white. */
  range: ValueRange;
  /** MONOCHROME1: the lowest value shows white. */
  inverted: boolean;
  /** Low bits a color sample deeper than 8 bits drops. */
  colorShift: number;
}>;

const BYTE_RANGE: ValueRange = { min: 0, max: 255 };

/**
 * The header's value range, as pydicom gives it for samples without a VOI
 * transform: Bits Stored and Pixel Representation, else the palette or
 * Modality LUT depth, then the rescale.
 */
export function clipDisplay({ dataset }: Pick<Instance, 'dataset'>) {
  const format = getPixelFormat(dataset);
  const range = getRescaledValueRange(format);
  const usable =
    range !== undefined &&
    Number.isFinite(range.min) &&
    Number.isFinite(range.max) &&
    range.max > range.min;
  return {
    range: usable ? range : BYTE_RANGE,
    inverted: isMonochrome1(dataset),
    colorShift: Math.max(0, format.bitsStored - 8),
  } satisfies ClipDisplay;
}

const asByte = (value: number) =>
  value <= 0 ? 0 : value >= 255 ? 255 : Math.round(value);

/** How a gray value shows: the display's range mapped onto 0 to 255. */
function grayByte({ range: { min, max }, inverted }: ClipDisplay) {
  const scale = 255 / (max - min);
  return (value: number) => {
    const shown = asByte((value - min) * scale);
    return inverted ? 255 - shown : shown;
  };
}

/** How a color sample shows: its high 8 bits. */
function colorByte({ colorShift }: ClipDisplay) {
  const scale = 2 ** -colorShift;
  return (value: number) => asByte(Math.floor(value * scale));
}

/** The width of 8 and 16 bit integer samples, the ones a table can hold. */
const tabulatedBits = (data: DecodedPixels['data']) =>
  data instanceof Uint8Array || data instanceof Int8Array
    ? 8
    : data instanceof Uint16Array || data instanceof Int16Array
      ? 16
      : undefined;

const shownTables = cachedBy<ClipDisplay, Map<string, Uint8Array>>(
  () => new Map()
);

/**
 * `show` of every value an 8 or 16 bit integer sample holds, indexed by the
 * value's low bits; undefined for samples too wide to tabulate. A clip's
 * tables are made once, as its display and sample type do not change.
 */
function shownTable(
  data: DecodedPixels['data'],
  display: ClipDisplay,
  kind: 'gray' | 'color',
  show: (value: number) => number
) {
  const bits = tabulatedBits(data);
  if (bits === undefined) return undefined;
  const signed = data instanceof Int8Array || data instanceof Int16Array;
  const tables = shownTables(display);
  const key = `${kind} ${signed ? 'signed' : 'unsigned'} ${bits}`;
  const made = tables.get(key);
  if (made) return made;
  const shift = 32 - bits;
  const table = new Uint8Array(2 ** bits);
  for (let low = 0; low < table.length; low += 1)
    table[low] = show(signed ? (low << shift) >> shift : low);
  tables.set(key, table);
  return table;
}

function colorAsRgb(
  data: DecodedPixels['data'],
  start: number,
  rgb: Uint8Array,
  display: ClipDisplay
) {
  if (display.colorShift === 0 && data instanceof Uint8Array) {
    rgb.set(data.subarray(start, start + rgb.length));
    return;
  }
  const shown = colorByte(display);
  const table = shownTable(data, display, 'color', shown);
  if (table) {
    const low = table.length - 1;
    for (let sample = 0; sample < rgb.length; sample += 1)
      rgb[sample] = table[data[start + sample] & low];
    return;
  }
  for (let sample = 0; sample < rgb.length; sample += 1)
    rgb[sample] = shown(data[start + sample]);
}

function grayAsRgb(
  data: DecodedPixels['data'],
  start: number,
  rgb: Uint8Array,
  display: ClipDisplay
) {
  const shown = grayByte(display);
  const table = shownTable(data, display, 'gray', shown);
  if (table) {
    const low = table.length - 1;
    for (let pixel = 0, at = 0; at < rgb.length; pixel += 1, at += 3) {
      const value = table[data[start + pixel] & low];
      rgb[at] = value;
      rgb[at + 1] = value;
      rgb[at + 2] = value;
    }
    return;
  }
  for (let pixel = 0, at = 0; at < rgb.length; pixel += 1, at += 3) {
    const value = shown(data[start + pixel]);
    rgb[at] = value;
    rgb[at + 1] = value;
    rgb[at + 2] = value;
  }
}

/** Whether `data` is one frame of 8 bit RGB alone in its buffer. */
const isLoneRgbFrame = (
  data: DecodedPixels['data'],
  count: number,
  shift: number
): data is Extract<DecodedPixels['data'], Uint8Array> =>
  shift === 0 &&
  data instanceof Uint8Array &&
  data.length === count * 3 &&
  data.byteOffset === 0 &&
  data.byteLength === data.buffer.byteLength;

/**
 * Frame `frame` of `pixels` as packed 8 bit RGB. Color samples keep their
 * high 8 bits; a gray sample maps the display's range onto 0 to 255 and
 * fills all three channels. A decode of one 8 bit RGB frame is returned as
 * it is; anything else is copied into new memory.
 */
export function asDisplayRgb(
  pixels: DecodedPixels,
  frame: number,
  display: ClipDisplay
) {
  const { data, components, size } = pixels;
  const count = size[0] * size[1];
  if (components === 3 && isLoneRgbFrame(data, count, display.colorShift))
    return data;
  const start = frame * count * components;
  const rgb = new Uint8Array(count * 3);
  if (components === 3) colorAsRgb(data, start, rgb, display);
  else if (components === 1) grayAsRgb(data, start, rgb, display);
  else throw new Error(`Cannot show pixels of ${components} samples`);
  return rgb;
}
