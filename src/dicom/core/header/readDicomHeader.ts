import { createDicomParser } from './dicomParser';
import {
  EXPLICIT_VR_BIG_ENDIAN,
  IMPLICIT_VR_LITTLE_ENDIAN,
  PIXEL_DATA_TAG,
  UNDEFINED_LENGTH,
  isTag,
  type DicomLayout,
} from '../metadata/dicomLayout';
import {
  concatBytes,
  dataViewOf,
  nextTask,
  toAscii,
  trimDicomPadding,
} from '../utils';

/** Where the Pixel Data element and its value sit in the source. */
export type PixelDataElement = Readonly<{
  /** Offset of the element's tag. */
  offset: number;
  valueOffset: number;
  /** Value length in bytes; absent for an undefined length, as encapsulated pixels have. */
  length?: number;
  /** OW values are 16 bit words, which a big endian file stores swapped. */
  vr: string;
}>;

const MODALITY = [0x0008, 0x0060] as const;
const PIXEL_GROUP = 0x7fe0;
const FLOAT_PIXEL_DATA_ELEMENTS = [0x0008, 0x0009];
/** Tag, VR, reserved bytes and a 32 bit length: the longest element head. */
const PIXEL_DATA_HEAD_LENGTH = 12;
const LONG_FORM_VRS = new Set(['OB', 'OD', 'OF', 'OL', 'OV', 'OW', 'UN']);

/** The radiotherapy objects that hold an image: RT Image and the RT Dose grid. */
const IMAGED_RADIOTHERAPY = new Set(['RTIMAGE', 'RTDOSE']);

/**
 * Radiotherapy objects other than RT Image and RT Dose are dropped on their
 * modality alone, so nothing past that element is read: a structure set
 * carries megabytes of contours.
 */
export const isDroppedRadiotherapy = (modality: string | undefined) =>
  modality !== undefined &&
  modality.startsWith('RT') &&
  !IMAGED_RADIOTHERAPY.has(modality);

/**
 * Float and Double Float Pixel Data end the header too, but are not located:
 * frames are indexed from integer samples only.
 */
const isFloatPixelData = (group: number, element: number) =>
  group === PIXEL_GROUP && FLOAT_PIXEL_DATA_ELEMENTS.includes(element);

function headerParser() {
  const found = {
    modality: undefined as string | undefined,
    layout: undefined as DicomLayout | undefined,
    transferSyntaxUid: undefined as string | undefined,
    atPixelData: false,
  };
  const parse = createDicomParser({
    stopAtElement: (group, element) => {
      found.atPixelData = isTag(PIXEL_DATA_TAG, group, element);
      return (
        found.atPixelData ||
        isFloatPixelData(group, element) ||
        isDroppedRadiotherapy(found.modality)
      );
    },
    onDataSet: (layout, transferSyntaxUid) => {
      found.layout = layout;
      found.transferSyntaxUid = transferSyntaxUid;
    },
    // Only Modality is read; other values are stepped over uncopied.
    keepsValue: (group, element) => isTag(MODALITY, group, element),
    onDataElement: (el) => {
      if (
        isTag(MODALITY, el.group, el.element) &&
        el.data instanceof Uint8Array
      )
        found.modality = trimDicomPadding(toAscii(el.data));
    },
  });
  return { parse, found };
}

type Parse = ReturnType<typeof headerParser>['parse'];

/** The most header bytes one task parses, so a long walk leaves the page turns. */
const PARSE_PIECE = 64 * 1024;

/** Parses `value` a piece per task; the parser's stop, if it reaches one. */
async function parseInPieces(parse: Parse, value: Uint8Array) {
  for (let at = 0; at < value.length; at += PARSE_PIECE) {
    if (at > 0) await nextTask();
    const parsed = parse(value.subarray(at, at + PARSE_PIECE));
    if (parsed.done) return parsed.value;
  }
  return undefined;
}

/**
 * Reads until the parser stops, plus `trailing` bytes past that point. A
 * negative stop position asks for the complete file, as a deflated one needs.
 */
async function readUntilStop(
  stream: ReadableStream<Uint8Array>,
  parse: Parse,
  trailing: () => number
) {
  const received: Uint8Array[] = [];
  let total = 0;
  let stop: { position: number } | undefined;
  const result = () => ({
    received,
    total,
    end: stop && stop.position >= 0 ? stop.position : undefined,
  });
  const reader = stream.getReader();
  try {
    for (;;) {
      const { end } = result();
      if (end !== undefined && total >= end + trailing()) return result();
      const { done, value } = await reader.read();
      if (done) return result();
      received.push(value);
      total += value.length;
      stop ??= await parseInPieces(parse, value);
    }
  } finally {
    // Not awaited, so the cancel lands before the stream refills its queue.
    reader.cancel().catch(() => {});
  }
}

/** Parses the Pixel Data element head; undefined when it is cut short or unexpected. */
function pixelDataElement(
  head: Uint8Array,
  offset: number,
  transferSyntaxUid: string
): PixelDataElement | undefined {
  if (head.length < 8) return undefined;
  const view = dataViewOf(head);
  const littleEndian = transferSyntaxUid !== EXPLICIT_VR_BIG_ENDIAN;
  const element = (length: number, headLength: number, vr: string) => ({
    offset,
    valueOffset: offset + headLength,
    length: length === UNDEFINED_LENGTH ? undefined : length,
    vr,
  });
  if (transferSyntaxUid === IMPLICIT_VR_LITTLE_ENDIAN)
    return element(view.getUint32(4, littleEndian), 8, 'OW');
  const vr = toAscii(head.subarray(4, 6));
  if (head.length < PIXEL_DATA_HEAD_LENGTH || !LONG_FORM_VRS.has(vr))
    return undefined;
  return element(view.getUint32(8, littleEndian), PIXEL_DATA_HEAD_LENGTH, vr);
}

/**
 * Reads a stream up to its Pixel Data element head and cancels it there,
 * since a stream that reads ahead pulls pixel data a header never uses. An
 * object with no Pixel Data, such as a structured report, is header to its
 * last byte.
 */
export async function readDicomHeader(stream: ReadableStream<Uint8Array>) {
  const { parse, found } = headerParser();
  const { received, total, end } = await readUntilStop(stream, parse, () =>
    found.atPixelData ? PIXEL_DATA_HEAD_LENGTH : 0
  );
  const { transferSyntaxUid } = found;
  const bytes = concatBytes(
    received,
    Math.min(total, (end ?? total) + PIXEL_DATA_HEAD_LENGTH)
  );
  return {
    header: bytes.subarray(0, end),
    layout: found.layout,
    transferSyntaxUid,
    pixelData:
      found.atPixelData && end !== undefined && transferSyntaxUid
        ? pixelDataElement(bytes.subarray(end), end, transferSyntaxUid)
        : undefined,
  };
}
