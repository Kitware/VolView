import dcmjs, { DicomElement, DicomReadStream } from 'dcmjs';
import {
  ELEMENT_HEAD_LENGTH,
  EXPLICIT_VR_BIG_ENDIAN,
  EXPLICIT_VR_LITTLE_ENDIAN,
  IMPLICIT_VR_LITTLE_ENDIAN,
  LAYOUT_HEAD_LENGTH,
  PART_10_HEADER_LENGTH,
  SHORT_LENGTH_VRS,
  UNDEFINED_LENGTH,
  dataSetSyntax,
  isDeflatedSyntax,
  opensWithVr,
  sniffDicomLayout,
} from './dicomLayout';
import { toAscii, trimDicomPadding } from '../utils';

const { encodingMapping } = dcmjs.constants;
const {
  DicomMessage,
  DicomMetaDictionary,
  ReadBufferStream,
  DeflatedReadBufferStream,
} = dcmjs.data;

const FILE_META_GROUP = 0x0002;
const FILE_META_GROUP_LENGTH = '00020000';
const TRANSFER_SYNTAX_UID = '00020010';
const PIXEL_DATA = '7FE00010';
const RESERVED_LENGTH = 2;

/** Reverses `toAscii`: one byte per code unit. */
export const toBytes = (raw: string) =>
  Uint8Array.from(raw, (char) => char.charCodeAt(0) & 0xff);

/**
 * dcmjs's table plus the Defined Terms of PS3.3 C.12.1.1.2 it lacks. A Map
 * keeps a name like 'constructor' from resolving to an inherited member.
 */
const ENCODING_LABELS = new Map(
  Object.entries({
    ...encodingMapping,
    'iso-ir-203': 'iso-8859-15',
    'iso-2022-ir-203': 'iso-8859-15',
  })
);

/** DICOM character set name to `TextDecoder` label. */
export const encodingLabel = (name: string) =>
  ENCODING_LABELS.get(
    trimDicomPadding(name).replace(/[_ ]/g, '-').toLowerCase()
  );

/**
 * One value as the file wrote it. A text VR is a byte string, so the Specific
 * Character Set can be applied once the whole data set is known.
 */
export type ParsedValue = string | number | Uint8Array;

/** One element, with no dcmjs object left in it. */
export type ParsedElement = {
  group: number;
  element: number;
  vr: string;
  values: ParsedValue[];
  /** Items of a sequence, each a list of elements. */
  items?: ParsedElement[][];
  /** Set when the element's header was read but its value was not. */
  unread?: { bytes: Uint8Array; reason: string };
};

/**
 * Keeps one code unit per byte so the Specific Character Set can be applied
 * once the whole data set is read. dcmjs otherwise picks a single decoder from
 * character set value 1, which is the default repertoire rather than the
 * extension that covers the non-ASCII characters.
 */
const byteDecoder = {
  decode: (view: ArrayBufferView) =>
    toAscii(new Uint8Array(view.buffer, view.byteOffset, view.byteLength)),
};

/**
 * Bounded item streams must keep their bytes until the enclosing dataset's
 * Specific Character Set is known, including an item's inherited repertoire.
 */
const readsBytes = (stream: DicomReadStream) => {
  stream.setDecoder(byteDecoder);
  const derive = stream.more.bind(stream);
  stream.more = (length: number) => readsBytes(derive(length));
  return stream;
};

const viewBytes = (value: unknown) => {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value))
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return undefined;
};

/** A group or element number as four upper case hexadecimal digits. */
export const hex4 = (value: number) =>
  value.toString(16).padStart(4, '0').toUpperCase();

/** A tag as dcmjs's dictionary keys it, such as (0020,0011). */
export const formatTag = (group: number, element: number) =>
  `(${hex4(group)},${hex4(element)})`;

export const dictionaryEntry = (group: number, element: number) =>
  DicomMetaDictionary.dictionary[formatTag(group, element)];

/** dcmjs reads from an ArrayBuffer, which a whole-buffer view already is. */
const bufferOf = (bytes: Uint8Array) =>
  bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
    ? (bytes.buffer as ArrayBuffer)
    : (bytes.slice().buffer as ArrayBuffer);

const pastDeflatedMeta = (syntax: unknown, offset: number, end: number) =>
  typeof syntax === 'string' && isDeflatedSyntax(syntax) && offset >= end;

/**
 * Opens the data set. A file without the Part 10 preamble is read from its
 * first element. The data set is read in the transfer syntax its first
 * element suggests when no file meta information names one, or when the named
 * one is a native little endian syntax in the other VR form.
 */
const openFile = (bytes: Uint8Array) => {
  const layout = sniffDicomLayout(bytes.subarray(0, LAYOUT_HEAD_LENGTH));

  const stream = new ReadBufferStream(bufferOf(bytes));
  stream.reset();
  if (layout.preamble) stream.increment(PART_10_HEADER_LENGTH);

  // Read group 2 sequentially when its group length is absent. A declared
  // length also prevents compressed data from being mistaken for more meta.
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
    const attribute = DicomMessage._readTag(stream, EXPLICIT_VR_LITTLE_ENDIAN);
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

  const dataSet = isDeflatedSyntax(syntax)
    ? new DeflatedReadBufferStream(stream)
    : stream;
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
  return new Uint8Array(dataSet.slice(0, dataSet.endOffset));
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

/**
 * dcmjs drops the trailing byte that padded a value to an even length, which
 * the file wrote. A UI's pad is a null byte and carries no value, so only the
 * space that pads a text VR is put back.
 */
const restorePadByte = (vr: string, values: string[]) => {
  const byteLength = values.reduce(
    (total, value) => total + value.length,
    values.length - 1
  );
  return vr !== 'UI' && byteLength % 2 === 1
    ? values.map((value, index) =>
        index === values.length - 1 ? `${value} ` : value
      )
    : values;
};

const rawValuesOf = (rawValues: unknown) => {
  if (rawValues == null) return [];
  return Array.isArray(rawValues) ? (rawValues as unknown[]) : [rawValues];
};

const parsedValues = (vr: string, rawValues: unknown): ParsedValue[] => {
  const values = rawValuesOf(rawValues);
  if (values.every((value): value is string => typeof value === 'string'))
    return restorePadByte(vr, values);
  return values.map((value) => {
    const bytes = viewBytes(value);
    if (bytes) return bytes;
    return typeof value === 'number' ? value : String(value);
  });
};

const groupOf = (tag: string) => Number.parseInt(tag.slice(0, 4), 16);
const elementOf = (tag: string) => Number.parseInt(tag.slice(4), 16);

const parsedElement = (element: DicomElement): ParsedElement => {
  const tag = element.tag.toCleanString();
  const vr = element.vr === 0 ? '' : element.vr.type;
  return {
    group: groupOf(tag),
    element: elementOf(tag),
    vr,
    values: parsedValues(vr, element.rawValues),
  };
};

const READ_OPTIONS = {
  untilTag: PIXEL_DATA,
  includeUntilTagValue: false,
  forceStoreRaw: true,
};

/** An Implicit VR Little Endian element: tag, 32 bit length and value. */
const implicitElement = (group: number, element: number, value: Uint8Array) => {
  const bytes = new Uint8Array(8 + value.length);
  const header = new DataView(bytes.buffer);
  header.setUint16(0, group, true);
  header.setUint16(2, element, true);
  header.setUint32(4, value.length, true);
  bytes.set(value, 8);
  return bytes;
};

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
    const bytes = implicitElement(group, element, takeValue(end));
    return readElements(
      readsBytes(new ReadBufferStream(bytes.buffer)),
      IMPLICIT_VR_LITTLE_ENDIAN,
      { stopAtPixelData: false }
    )[0];
  }

  const head = {
    group,
    element,
    vr: sequence.unknown ? 'UN' : 'SQ',
    values: [],
  };
  dataSet.offset = valueStart;
  try {
    const itemSyntax = sequence.unknown ? IMPLICIT_VR_LITTLE_ENDIAN : syntax;
    return { ...head, items: readSequenceItems(dataSet, itemSyntax, end) };
  } catch (error) {
    if (end === undefined) throw error;
    return {
      ...head,
      unread: { bytes: takeValue(end), reason: String(error) },
    };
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
  if (group === 0xfffe && element === 0xe0dd) return undefined;
  if (group !== 0xfffe || element !== 0xe000)
    throw new Error('Expected a sequence item');
  return length;
}

/** Some writers encode items in the other VR form than their sequence. */
const itemContentSyntax = (dataSet: DicomReadStream, syntax: string) => {
  if (syntax === EXPLICIT_VR_BIG_ENDIAN) return syntax;
  const { offset } = dataSet;
  const head = new Uint8Array(
    dataSet.slice(offset, offset + ELEMENT_HEAD_LENGTH)
  );
  return opensWithVr(head)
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
    assertSequenceBounds(dataSet.offset, end, 8);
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
  if (group !== 0xfffe || element !== 0xe00d) {
    dataSet.offset = start;
    return false;
  }
  dataSet.increment(4);
  return true;
};

const isPixelData = ({ group, element }: { group: number; element: number }) =>
  group === 0x7fe0 && element === 0x0010;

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
      `Element (${hex4(group)},${hex4(element)}) needs ${length} bytes; ${remain} remain`
    );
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

  const element = DicomMessage._readTag(
    dataSet,
    syntax,
    stopAtPixelData ? READ_OPTIONS : { forceStoreRaw: true }
  );
  const done = stopAtPixelData && element.tag.toCleanString() === PIXEL_DATA;
  if (done || element.vr === 0) return { element: undefined, done };
  const parsed = parsedElement(element);
  // dcmjs reads an empty fixed-size number as its default of 0.
  const values = head.length === 0 ? [] : parsed.values;
  return { element: { ...parsed, values }, done };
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
