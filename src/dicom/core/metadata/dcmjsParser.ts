import dcmjs, { DicomElement, DicomReadStream } from 'dcmjs';
import {
  ELEMENT_HEAD_LENGTH,
  EXPLICIT_VR_BIG_ENDIAN,
  EXPLICIT_VR_LITTLE_ENDIAN,
  FILE_META_GROUP,
  IMPLICIT_VR_LITTLE_ENDIAN,
  LAYOUT_HEAD_LENGTH,
  PART_10_HEADER_LENGTH,
  SHORT_LENGTH_VRS,
  ITEM_DELIMITER_TAG,
  ITEM_HEAD_LENGTH,
  ITEM_TAG,
  PIXEL_DATA_TAG,
  SEQUENCE_DELIMITER_TAG,
  UNDEFINED_LENGTH,
  dataSetSyntax,
  hex4,
  isDeflatedSyntax,
  isTag,
  itemIsExplicitVr,
  sniffDicomLayout,
  tagName,
} from './dicomLayout';
import { bytesOf, ownedBytes, toAscii } from '../utils';

const {
  DicomMessage,
  DicomMetaDictionary,
  ReadBufferStream,
  DeflatedReadBufferStream,
} = dcmjs.data;

const FILE_META_GROUP_LENGTH = '00020000';
const TRANSFER_SYNTAX_UID = '00020010';
const PIXEL_DATA = '7FE00010';
const RESERVED_LENGTH = 2;

/**
 * One value as the file wrote it, before its padding is stripped. A text VR is
 * a byte string, so the Specific Character Set can be applied once the whole
 * data set is known.
 */
export type ParsedValue = string | number | Uint8Array;

/** One element, with no dcmjs object left in it. */
export type ParsedElement = {
  /** The tag as `ggggeeee` in upper case hexadecimal. */
  tag: string;
  group: number;
  element: number;
  vr: string;
  values: ParsedValue[];
  /** Items of a sequence, each a list of elements. */
  items?: ParsedElement[][];
  /** Set when the element's header was read but its value was not. */
  unread?: { reason: string };
};

/**
 * Keeps one code unit per byte so the Specific Character Set can be applied
 * once the whole data set is read. dcmjs otherwise picks a single decoder from
 * character set value 1, which is the default repertoire rather than the
 * extension that covers the non-ASCII characters.
 */
const byteDecoder = {
  decode: (view: ArrayBufferView) => toAscii(bytesOf(view)),
};

/**
 * A defined-length item read in place, since dcmjs's `more` copies it and
 * nested items would each hold a copy of their contents. The window shares
 * its parent's buffers, but its view ends with the item, so no read, even of
 * a value of undefined length, runs past it.
 */
const itemWindow = (stream: DicomReadStream, length: number) => {
  const start = stream.offset;
  const stop = start + length;
  if (stop > stream.endOffset)
    throw new Error('Request more than currently allocated buffer');
  const window = new ReadBufferStream(stream, true, { start, stop });
  const { view } = window;
  view.byteLength = stop;
  view.lengths = view.lengths.map((bufferLength, index) =>
    Math.max(0, Math.min(bufferLength, stop - view.offsets[index]))
  );
  stream.increment(length);
  return window;
};

/**
 * Bounded item streams must keep their bytes until the enclosing dataset's
 * Specific Character Set is known, including an item's inherited repertoire.
 */
const readsBytes = (stream: DicomReadStream) => {
  stream.setDecoder(byteDecoder);
  stream.more = (length: number) => readsBytes(itemWindow(stream, length));
  return stream;
};

const viewBytes = (value: unknown) => {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) return bytesOf(value);
  return undefined;
};

/** A tag as `ggggeeee`, the form dcmjs's `toCleanString` gives. */
const tagKey = (group: number, element: number) =>
  `${hex4(group)}${hex4(element)}`;

export const dictionaryEntry = (group: number, element: number) =>
  DicomMetaDictionary.dictionary[tagName(group, element)];

const dictionaryVr = (group: number, element: number) =>
  dictionaryEntry(group, element)?.vr;

/**
 * Whether the meta loop has passed the group length once a deflated syntax is
 * named, since the bytes after it are compressed rather than more meta.
 */
const pastDeflatedMeta = (syntax: unknown, offset: number, end: number) =>
  typeof syntax === 'string' && isDeflatedSyntax(syntax) && offset >= end;

/**
 * The stream's deflated data set, inflated whole. The inflater throws a bare
 * string for a corrupt stream and gives no result for one cut short, which
 * fails as a TypeError inside dcmjs.
 */
const inflated = (stream: DicomReadStream) => {
  try {
    return new DeflatedReadBufferStream(stream);
  } catch (error) {
    const reason =
      typeof error === 'string'
        ? error
        : error instanceof TypeError
          ? 'the stream ends before its last block'
          : (error as Error)?.message;
    throw new Error(`The deflated data set is corrupt or cut short: ${reason}`);
  }
};

/**
 * Opens the data set. A file without the Part 10 preamble is read from its
 * first element. The data set is read in the transfer syntax its first
 * element suggests when no file meta information names one, or when the named
 * one is a native little endian syntax in the other VR form.
 */
const openFile = (bytes: Uint8Array) => {
  const layout = sniffDicomLayout(bytes.subarray(0, LAYOUT_HEAD_LENGTH));

  const stream = new ReadBufferStream(ownedBytes(bytes).buffer as ArrayBuffer);
  stream.reset();
  if (layout.preamble) stream.increment(PART_10_HEADER_LENGTH);

  // Read group 2 sequentially when its group length is absent. A declared
  // length also prevents compressed data from being mistaken for more meta.
  // Some writers encode it in implicit VR, which its first element shows.
  const metaSyntax = dataSetSyntax(
    undefined,
    bytes.subarray(stream.offset, stream.offset + ELEMENT_HEAD_LENGTH)
  );
  let named: unknown;
  let metaEnd = bytes.length;
  stream.setEndian(true);
  while (
    layout.fileMeta &&
    !stream.end() &&
    !pastDeflatedMeta(named, stream.offset, metaEnd)
  ) {
    const start = stream.offset;
    const group = stream.readUint16();
    stream.offset = start;
    if (group !== FILE_META_GROUP) break;
    const attribute = DicomMessage._readTag(stream, metaSyntax);
    const tag = attribute.tag.toCleanString();
    if (tag === FILE_META_GROUP_LENGTH) {
      const [length] = attribute.values as number[];
      metaEnd = stream.offset + length;
    }
    if (tag === TRANSFER_SYNTAX_UID) [named] = attribute.values as unknown[];
  }
  const { offset } = stream;
  const syntax = dataSetSyntax(
    typeof named === 'string' ? named : undefined,
    bytes.subarray(offset, offset + ELEMENT_HEAD_LENGTH)
  );

  const dataSet = isDeflatedSyntax(syntax) ? inflated(stream) : stream;
  return {
    dataSet: readsBytes(dataSet),
    syntax: DicomMessage._normalizeSyntax(syntax),
  };
};

/**
 * The data set of a Deflated Explicit VR Little Endian file, inflated as the
 * parser reads it: Explicit VR Little Endian with no preamble or file meta
 * information. Bytes after the deflate stream are ignored, which the
 * browser's own inflater refuses.
 */
export function inflateDataSet(bytes: Uint8Array) {
  const { dataSet } = openFile(bytes);
  // The inflated data set is one buffer of its own, so a view needs no copy.
  const [buffer] = dataSet.view.buffers;
  return new Uint8Array(buffer, 0, dataSet.endOffset);
}

const needsSequenceReader = (vr: string | undefined, length: number) =>
  vr === 'SQ' ||
  ((vr === 'UN' || vr === undefined) && length === UNDEFINED_LENGTH);

/**
 * A known UN retains its implicit encoding even inside an explicit dataset.
 */
const isKnownUnknown = (
  vr: string | undefined,
  group: number,
  element: number
) => {
  if (vr !== 'UN') return false;
  const known = dictionaryEntry(group, element)?.vr;
  return known !== undefined && known !== 'UN';
};

const peekElementHead = (dataSet: DicomReadStream, syntax: string) => {
  const start = dataSet.offset;
  const implicit = syntax === IMPLICIT_VR_LITTLE_ENDIAN;
  dataSet.setEndian(syntax !== EXPLICIT_VR_BIG_ENDIAN);
  const group = dataSet.readUint16();
  const element = dataSet.readUint16();
  const vr = implicit ? dictionaryEntry(group, element)?.vr : dataSet.readVR();
  const length32 = implicit || !SHORT_LENGTH_VRS.has(vr ?? '');
  if (length32 && !implicit) dataSet.increment(RESERVED_LENGTH);
  const length = length32 ? dataSet.readUint32() : dataSet.readUint16();
  const valueStart = dataSet.offset;
  dataSet.offset = start;
  return { group, element, vr, length, valueStart };
};

type ElementHead = ReturnType<typeof peekElementHead>;

const sequenceOf = ({
  group,
  element,
  vr,
  length,
  valueStart,
}: ElementHead) => {
  const knownUnknown = isKnownUnknown(vr, group, element);
  return needsSequenceReader(vr, length) || knownUnknown
    ? {
        unknown: vr === 'UN',
        group,
        element,
        valueStart,
        end: length === UNDEFINED_LENGTH ? undefined : valueStart + length,
      }
    : undefined;
};

const rawValuesOf = (rawValues: unknown) => {
  if (rawValues == null) return [];
  return Array.isArray(rawValues) ? (rawValues as unknown[]) : [rawValues];
};

// dcmjs may drop a value's last pad byte; the data set strips the rest.
const parsedValues = (rawValues: unknown): ParsedValue[] =>
  rawValuesOf(rawValues).map((value) => {
    const bytes = viewBytes(value);
    if (bytes) return bytes;
    return typeof value === 'number' ? value : String(value);
  });

const groupOf = (tag: string) => Number.parseInt(tag.slice(0, 4), 16);
const elementOf = (tag: string) => Number.parseInt(tag.slice(4), 16);

const WORD_WIDTHS: Record<string, number> = {
  OW: 2,
  OL: 4,
  OF: 4,
  OD: 8,
  OV: 8,
};

/**
 * dcmjs 1.x swaps the words of a big endian OW, OL, OF, OD or OV value to
 * little endian as it reads. The consumers here read the bytes as the file
 * wrote them, so the swap is undone.
 */
const fileByteOrder = (values: ParsedValue[], width: number) =>
  values.map((value) => {
    if (!(value instanceof Uint8Array)) return value;
    const bytes = value.slice();
    for (let i = 0; i + width <= bytes.length; i += width)
      bytes.subarray(i, i + width).reverse();
    return bytes;
  });

const parsedElement = (
  element: DicomElement,
  syntax: string
): ParsedElement => {
  const tag = element.tag.toCleanString();
  const vr = element.vr === 0 ? '' : element.vr.type;
  const values = parsedValues(element.rawValues);
  const width = WORD_WIDTHS[vr];
  return {
    tag,
    group: groupOf(tag),
    element: elementOf(tag),
    vr,
    values:
      width && syntax === EXPLICIT_VR_BIG_ENDIAN
        ? fileByteOrder(values, width)
        : values,
  };
};

const READ_OPTIONS = {
  untilTag: PIXEL_DATA,
  includeUntilTagValue: false,
  forceStoreRaw: true,
};

/** An Implicit VR Little Endian element: tag, 32 bit length and value. */
const implicitElement = (group: number, element: number, value: Uint8Array) => {
  const bytes = new Uint8Array(ITEM_HEAD_LENGTH + value.length);
  const header = new DataView(bytes.buffer);
  header.setUint16(0, group, true);
  header.setUint16(2, element, true);
  header.setUint32(4, value.length, true);
  bytes.set(value, ITEM_HEAD_LENGTH);
  return bytes;
};

/**
 * The syntax the items of a UN sequence are read in. PS3.5 6.2.2 encodes them
 * in Implicit VR Little Endian. Some writers relabel an explicit VR sequence
 * UN and keep its items' encoding, so in an Explicit VR Little Endian data set
 * pydicom reads these items as it reads those of an explicit VR sequence,
 * judging each by its first element.
 */
const unknownItemsSyntax = (syntax: string) =>
  syntax === EXPLICIT_VR_LITTLE_ENDIAN ? syntax : IMPLICIT_VR_LITTLE_ENDIAN;

const readSequence = (
  dataSet: DicomReadStream,
  syntax: string,
  sequence: NonNullable<ReturnType<typeof sequenceOf>>
): ParsedElement => {
  const { group, element, valueStart, end } = sequence;
  if (end !== undefined && end > dataSet.endOffset)
    throw new Error('Sequence exceeds the available dataset bytes');
  const takeValue = (valueEnd: number) => {
    const value = new Uint8Array(dataSet.slice(valueStart, valueEnd));
    dataSet.offset = valueEnd;
    return value;
  };
  if (sequence.unknown && end !== undefined) {
    // PS3.5 6.2.2: a known UN value retains Implicit VR Little Endian encoding.
    // A sequence's items are read in place, as those of an SQ are.
    if (dictionaryVr(group, element) === 'SQ') {
      dataSet.offset = valueStart;
      const value = readsBytes(itemWindow(dataSet, end - valueStart));
      return readSequence(value, unknownItemsSyntax(syntax), {
        ...sequence,
        unknown: false,
      });
    }
    const bytes = implicitElement(group, element, takeValue(end));
    return readElements(
      readsBytes(new ReadBufferStream(bytes.buffer)),
      IMPLICIT_VR_LITTLE_ENDIAN,
      { stopAtPixelData: false }
    )[0];
  }

  const head = {
    tag: tagKey(group, element),
    group,
    element,
    vr: sequence.unknown ? 'UN' : 'SQ',
    values: [],
  };
  dataSet.offset = valueStart;
  try {
    const itemSyntax = sequence.unknown ? unknownItemsSyntax(syntax) : syntax;
    return { ...head, items: readSequenceItems(dataSet, itemSyntax, end) };
  } catch (error) {
    if (end === undefined) throw error;
    dataSet.offset = end;
    return { ...head, unread: { reason: String(error) } };
  }
};

const assertSequenceBounds = (
  offset: number,
  end: number | undefined,
  length = 0
) => {
  if (end !== undefined && offset + length > end)
    throw new Error('Sequence item exceeds the declared sequence length');
};

function readSequenceItemLength(dataSet: DicomReadStream, syntax: string) {
  dataSet.setEndian(syntax !== EXPLICIT_VR_BIG_ENDIAN);
  const group = dataSet.readUint16();
  const element = dataSet.readUint16();
  const length = dataSet.readUint32();
  // Some writers give a delimiter a nonzero length, which GDCM ignores too.
  if (isTag(SEQUENCE_DELIMITER_TAG, group, element)) return undefined;
  if (!isTag(ITEM_TAG, group, element))
    throw new Error('Expected a sequence item');
  return length;
}

/** An explicit VR sequence can hold implicit VR items. */
const itemContentSyntax = (dataSet: DicomReadStream, syntax: string) => {
  if (syntax !== EXPLICIT_VR_LITTLE_ENDIAN) return syntax;
  const { offset } = dataSet;
  const head = new Uint8Array(
    dataSet.slice(offset, offset + ELEMENT_HEAD_LENGTH)
  );
  return itemIsExplicitVr(true, head)
    ? EXPLICIT_VR_LITTLE_ENDIAN
    : IMPLICIT_VR_LITTLE_ENDIAN;
};

function readSequenceItems(
  dataSet: DicomReadStream,
  syntax: string,
  end: number | undefined
) {
  const items: ParsedElement[][] = [];
  while (end === undefined || dataSet.offset < end) {
    assertSequenceBounds(dataSet.offset, end, ITEM_HEAD_LENGTH);
    const length = readSequenceItemLength(dataSet, syntax);
    if (length === undefined) {
      assertSequenceBounds(dataSet.offset, end);
      // A defined length still bounds the value after a premature delimiter.
      // Its trailing bytes cannot become elements of the enclosing dataset.
      if (end !== undefined) dataSet.offset = end;
      return items;
    }
    assertSequenceBounds(
      dataSet.offset,
      end,
      length === UNDEFINED_LENGTH ? 0 : length
    );
    const contentSyntax = itemContentSyntax(dataSet, syntax);
    items.push(
      length === UNDEFINED_LENGTH
        ? readElements(dataSet, contentSyntax, {
            untilItemDelimiter: true,
            stopAtPixelData: false,
          })
        : readElements(dataSet.more(length), contentSyntax, {
            stopAtPixelData: false,
          })
    );
    assertSequenceBounds(dataSet.offset, end);
  }
  return items;
}

/** Consumes an item delimiter, ignoring its length, or leaves an element unread. */
const readItemDelimiter = (dataSet: DicomReadStream, syntax: string) => {
  const start = dataSet.offset;
  dataSet.setEndian(syntax !== EXPLICIT_VR_BIG_ENDIAN);
  const group = dataSet.readUint16();
  const element = dataSet.readUint16();
  if (!isTag(ITEM_DELIMITER_TAG, group, element)) {
    dataSet.offset = start;
    return false;
  }
  dataSet.increment(4);
  return true;
};

const isPixelData = ({ group, element }: { group: number; element: number }) =>
  isTag(PIXEL_DATA_TAG, group, element);

// dcmjs reads a text value cut short by the end of the bytes as a shorter value.
const assertValueFits = (
  dataSet: DicomReadStream,
  head: ElementHead,
  stopAtPixelData: boolean
) => {
  const { group, element, length, valueStart } = head;
  if (length === UNDEFINED_LENGTH || (stopAtPixelData && isPixelData(head)))
    return;
  const remain = dataSet.endOffset - valueStart;
  if (length > remain)
    throw new Error(
      `Element ${tagName(group, element)} needs ${length} bytes; ${remain} remain`
    );
};

/**
 * A defined-length explicit UN value is opaque bytes. dcmjs 1.x reads one
 * that starts with an item tag as a sequence, which shows as junk and can run
 * past the value's length, so it is taken as bytes here, as dcmjs 0.x did.
 */
const opaqueUnknown = (
  dataSet: DicomReadStream,
  head: ElementHead,
  stopAtPixelData: boolean
): ParsedElement | undefined => {
  const { group, element, vr, length, valueStart } = head;
  const tag = tagKey(group, element);
  if (vr !== 'UN' || length === UNDEFINED_LENGTH) return undefined;
  if (stopAtPixelData && tag === PIXEL_DATA) return undefined;
  const value = new Uint8Array(dataSet.slice(valueStart, valueStart + length));
  dataSet.offset = valueStart + length;
  return { tag, group, element, vr, values: [value] };
};

const readOptions = (stopAtPixelData: boolean) =>
  stopAtPixelData ? READ_OPTIONS : { forceStoreRaw: true };

const readWithDcmjs = (
  dataSet: DicomReadStream,
  syntax: string,
  head: ElementHead,
  stopAtPixelData: boolean
) => {
  const element = DicomMessage._readTag(
    dataSet,
    syntax,
    readOptions(stopAtPixelData)
  );
  const done = stopAtPixelData && element.tag.toCleanString() === PIXEL_DATA;
  if (done || element.vr === 0) return { element: undefined, done };
  const parsed = parsedElement(element, syntax);
  // dcmjs reads an empty fixed-size number as its default of 0.
  const values = head.length === 0 ? [] : parsed.values;
  return { element: { ...parsed, values }, done };
};

const readNextElement = (
  dataSet: DicomReadStream,
  syntax: string,
  stopAtPixelData: boolean
) => {
  const head = peekElementHead(dataSet, syntax);
  const sequence = sequenceOf(head);
  if (sequence && stopAtPixelData && isPixelData(sequence))
    return { element: undefined, done: true };
  if (sequence)
    return { element: readSequence(dataSet, syntax, sequence), done: false };
  assertValueFits(dataSet, head, stopAtPixelData);
  const opaque = opaqueUnknown(dataSet, head, stopAtPixelData);
  if (opaque) return { element: opaque, done: false };
  return readWithDcmjs(dataSet, syntax, head, stopAtPixelData);
};

const readElements = (
  dataSet: DicomReadStream,
  syntax: string,
  { untilItemDelimiter = false, stopAtPixelData = true } = {}
) => {
  const elements: ParsedElement[] = [];
  let done = false;
  while (!done && !dataSet.end()) {
    if (untilItemDelimiter && readItemDelimiter(dataSet, syntax))
      return elements;
    const next = readNextElement(dataSet, syntax, stopAtPixelData);
    done = next.done;
    if (next.element) elements.push(next.element);
  }
  if (untilItemDelimiter)
    throw new Error('Missing delimiter of an undefined-length sequence item');
  return elements;
};

/** Reads a Part 10 file's data set elements, stopping before Pixel Data. */
export const parseDicomElements = (bytes: Uint8Array) => {
  const { dataSet, syntax } = openFile(bytes);
  return readElements(dataSet, syntax);
};
