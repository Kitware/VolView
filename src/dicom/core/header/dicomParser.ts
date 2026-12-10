import StreamingByteReader from './streamingByteReader';
import { toAscii, asCoroutine, trimDicomPadding, dataViewOf } from '../utils';
import {
  ELEMENT_HEAD_LENGTH,
  EXPLICIT_VR_BIG_ENDIAN,
  FILE_META_GROUP,
  IMPLICIT_VR_LITTLE_ENDIAN,
  ITEM_HEAD_LENGTH,
  LAYOUT_HEAD_LENGTH,
  PART_10_HEADER_LENGTH,
  SHORT_LENGTH_VRS,
  ITEM_DELIMITER_TAG,
  ITEM_TAG,
  SEQUENCE_DELIMITER_TAG,
  TRANSFER_SYNTAX_UID_TAG,
  UNDEFINED_LENGTH,
  dataSetSyntax,
  isTag,
  isDeflatedSyntax,
  itemIsExplicitVr,
  opensWithVr,
  readingNested,
  sniffDicomLayout,
  tagName,
  type DicomLayout,
  type DicomTag,
} from '../metadata/dicomLayout';

export type DataElement = {
  group: number;
  element: number;
  vr: string;
  length: number;
  /**
   * Absent for sequences, encapsulated values and values the parser was not
   * asked to keep, which are only stepped over.
   */
  data: Uint8Array | undefined;
};

type DataElementCallback = (el: DataElement) => void;

/** Whether the value of an element is read, rather than stepped over. */
type KeepsValue = (group: number, element: number) => boolean;

type ParseOptions = {
  littleEndian?: boolean;
  explicitVr?: boolean;
  onDataElement?: DataElementCallback;
  /** Every value is kept when absent. */
  keepsValue?: KeepsValue;
};

const isEncapsulatedValue = (vr: string, length: number) =>
  length === UNDEFINED_LENGTH && (vr === 'OB' || vr === 'OW');

// The VRs whose value may have an undefined length (PS3.5 7.1.2, 7.5).
const UNDEFINED_LENGTH_VRS = new Set(['SQ', 'UN', 'OB', 'OW']);

function* readItemHead(
  reader: StreamingByteReader,
  { littleEndian = false }: ParseOptions
) {
  const view = dataViewOf(yield* reader.read(ITEM_HEAD_LENGTH));
  return {
    group: view.getUint16(0, littleEndian),
    element: view.getUint16(2, littleEndian),
    length: view.getUint32(4, littleEndian),
  };
}

/**
 * Peeks the data element group num and element num
 *
 * Assumes the reader is pointing to the start of a Data Element.
 */
function* peekElementTag(
  reader: StreamingByteReader,
  { littleEndian = false } = {}
) {
  const view = dataViewOf(yield* reader.read(4, { peek: true }));
  return [
    view.getUint16(0, littleEndian),
    view.getUint16(2, littleEndian),
  ] as DicomTag;
}

/**
 * Reads an element value.
 *
 * Assumes the reader is pointing to the first byte of an element's value.
 *
 * Returns no data for sequences, encapsulated values and values not kept,
 * but the reader pointer is advanced.
 */
function* readElementValue(
  reader: StreamingByteReader,
  vr: string,
  length: number,
  {
    explicitVr = false,
    littleEndian = false,
    keep = true,
  }: ParseOptions & { keep?: boolean } = {}
): Generator<Uint8Array | undefined, DataElement['data'], Uint8Array> {
  // See examples: https://dicom.nema.org/medical/dicom/current/output/chtml/part05/sect_7.5.2.html
  // PS3.5 6.2.2: an undefined-length UN holds sequence items encoded in
  // Implicit VR Little Endian. Some writers relabel an explicit VR sequence UN
  // and keep its items' encoding, so pydicom reads these items as it reads
  // those of an explicit VR sequence, judging each by its first element.
  if (vr === 'UN' && length === UNDEFINED_LENGTH) {
    yield* skipSequenceValue(reader, length, {
      explicitVr: true,
      littleEndian: true,
    });
    return undefined;
  }

  if (vr === 'SQ') {
    yield* skipSequenceValue(reader, length, { explicitVr, littleEndian });
    return undefined;
  }

  if (isEncapsulatedValue(vr, length)) {
    yield* readFragments(reader, { littleEndian });
    return undefined;
  }

  if (!keep) {
    yield* reader.seek(length);
    return undefined;
  }
  return yield* reader.read(length);
}

/** Fragment lengths bound opaque pixels, which can contain delimiter bytes. */
function* readFragments(reader: StreamingByteReader, opts: ParseOptions) {
  for (;;) {
    const { group, element, length } = yield* readItemHead(reader, opts);
    if (isTag(SEQUENCE_DELIMITER_TAG, group, element) && length === 0) return;
    if (!isTag(ITEM_TAG, group, element) || length === UNDEFINED_LENGTH)
      throw new Error('Expected a defined-length encapsulated fragment');
    yield* reader.seek(length);
  }
}

/**
 * Reads the data element at point.
 *
 * Does not parse the value according to VR or transfer syntax.
 *
 * Assumes the reader is pointing to the start of a Data Element.
 * https://dicom.nema.org/medical/dicom/current/output/chtml/part05/chapter_7.html#sect_7.1.1
 */
function* readDataElement(reader: StreamingByteReader, opts: ParseOptions) {
  const { littleEndian = false, explicitVr = false } = opts;
  const head = dataViewOf(yield* reader.read(ITEM_HEAD_LENGTH));
  const group = head.getUint16(0, littleEndian);
  const element = head.getUint16(2, littleEndian);
  let vr = '';
  let length: number;

  if (explicitVr) {
    vr = String.fromCharCode(head.getUint8(4), head.getUint8(5));
    // A long-form VR has two reserved bytes, then a 32 bit length.
    length = SHORT_LENGTH_VRS.has(vr)
      ? head.getUint16(6, littleEndian)
      : yield* reader.readUint32({ littleEndian });
  } else {
    length = head.getUint32(4, littleEndian);
    // An implicit VR element of undefined length is read as a sequence.
    if (length === UNDEFINED_LENGTH) vr = 'SQ';
  }
  if (length === UNDEFINED_LENGTH && !UNDEFINED_LENGTH_VRS.has(vr))
    throw new Error(
      `Element ${tagName(group, element)} has VR ${vr} and an undefined length, which only SQ, UN, OB and OW may have`
    );

  const data = yield* readElementValue(reader, vr, length, {
    littleEndian,
    explicitVr,
    keep: opts.keepsValue?.(group, element) ?? true,
  });
  return { group, element, vr, length, data };
}

/**
 * Stops the reader at the beginning of the data element that satisfies untilFn
 * and returns that element's tag.
 *
 * Assumes the reader is pointing to the start of a Data Element.
 *
 * untilFn is passed (group, element)
 */
function* readDataElementsUntil(
  reader: StreamingByteReader,
  untilFn: (group: number, element: number) => boolean,
  opts: ParseOptions
) {
  while (true) {
    const tag = yield* peekElementTag(reader, opts);
    if (untilFn(...tag)) {
      return tag;
    }
    const el = yield* readDataElement(reader, opts);
    opts.onDataElement?.(el);
  }
}

function* skipSequenceItem(
  reader: StreamingByteReader,
  itemByteLength: number,
  opts: ParseOptions
) {
  if (itemByteLength !== UNDEFINED_LENGTH) {
    yield* reader.seek(itemByteLength);
    return;
  }
  const head = yield* reader.read(ELEMENT_HEAD_LENGTH, { peek: true });
  const explicitVr = itemIsExplicitVr(opts.explicitVr ?? false, head);
  yield* readDataElementsUntil(
    reader,
    (group, element) => isTag(ITEM_DELIMITER_TAG, group, element),
    { ...opts, explicitVr, onDataElement: undefined, keepsValue: () => false }
  );
  yield* reader.seek(ITEM_HEAD_LENGTH);
}

/**
 * Steps over a sequence value. A defined length says where the value or item
 * ends, so only undefined lengths are walked, to find their delimiters.
 *
 * The reader must be pointing to the start of the sequence's data, namely the first item or the sequence delimitation item.
 *
 * See: https://dicom.nema.org/medical/dicom/current/output/chtml/part05/sect_7.5.html
 * and: https://dicom.nema.org/medical/dicom/current/output/chtml/part05/sect_7.5.2.html
 */
function* skipSequenceValue(
  reader: StreamingByteReader,
  byteLength: number,
  opts: ParseOptions
) {
  if (byteLength !== UNDEFINED_LENGTH) {
    yield* reader.seek(byteLength);
    return;
  }
  for (;;) {
    const { group, element, length } = yield* readItemHead(reader, opts);
    if (isTag(ITEM_TAG, group, element)) {
      yield* skipSequenceItem(reader, length, opts);
    } else if (isTag(SEQUENCE_DELIMITER_TAG, group, element)) {
      return;
    } else {
      throw new Error(
        `Expected a sequence item, found ${tagName(group, element)}`
      );
    }
  }
}

/**
 * Reads the file meta information and returns the transfer syntax it names.
 * Part 10 encodes it in Explicit VR Little Endian, but some writers use
 * Implicit VR Little Endian, which its first element shows.
 */
function* readFileMetaInfo(
  reader: StreamingByteReader,
  { onDataElement, keepsValue }: ReadDicomOptions
) {
  const head = yield* reader.read(ELEMENT_HEAD_LENGTH, { peek: true });
  const encoding = { explicitVr: opensWithVr(head), littleEndian: true };
  const [nextGroup] = yield* readDataElementsUntil(
    reader,
    (group, element) =>
      group !== FILE_META_GROUP ||
      isTag(TRANSFER_SYNTAX_UID_TAG, group, element),
    { ...encoding, onDataElement, keepsValue }
  );
  // Past group 0002 the data set's own encoding is unknown, pixels included.
  if (nextGroup !== FILE_META_GROUP) return undefined;

  const transferSyntaxUidElement = yield* readDataElement(reader, encoding);
  onDataElement?.(transferSyntaxUidElement);

  if (encoding.explicitVr && transferSyntaxUidElement.vr !== 'UI')
    throw new Error('Transfer syntax UID element does not have a VR of UI');
  if (!transferSyntaxUidElement.data)
    throw new Error('Did not get data for the transfer syntax UID element');

  // Some writers pad the UID with a space rather than the null UI requires.
  const transferSyntaxUid = trimDicomPadding(
    toAscii(transferSyntaxUidElement.data, { ignoreNulls: true })
  );

  // Compressed bytes can resemble meta elements. The complete reader will
  // locate the end of group 2 and inflate the dataset before walking it.
  if (isDeflatedSyntax(transferSyntaxUid)) return transferSyntaxUid;

  // The meta group ends at the first element outside group 0002.
  // https://dicom.nema.org/medical/dicom/current/output/html/part10.html#table_7.1-1
  yield* readDataElementsUntil(reader, (group) => group !== FILE_META_GROUP, {
    ...encoding,
    onDataElement,
    keepsValue,
  });

  return transferSyntaxUid;
}

type ReadDicomOptions = {
  stopAtElement: (group: number, element: number) => boolean;
  onDataElement?: DataElementCallback;
  /**
   * Which values `onDataElement` is given; the others are stepped over
   * without being copied. Every value is given when absent.
   */
  keepsValue?: KeepsValue;
  /** Called once the layout and the syntax the data set is read in are settled. */
  onDataSet?(layout: DicomLayout, transferSyntaxUid: string): void;
};

function* readDicomUntilPixelData(opts: ReadDicomOptions) {
  const reader = new StreamingByteReader();

  // Peeked rather than read: a file without the Part 10 preamble has its
  // first element at byte 0.
  const head = yield* reader.read(LAYOUT_HEAD_LENGTH, { peek: true });
  const layout = sniffDicomLayout(head);
  if (layout.preamble) yield* reader.seek(PART_10_HEADER_LENGTH);

  const named = layout.fileMeta
    ? yield* readFileMetaInfo(reader, opts)
    : undefined;
  const first = yield* reader.read(ELEMENT_HEAD_LENGTH, { peek: true });
  const transferSyntaxUid = dataSetSyntax(named, first);
  opts.onDataSet?.(layout, transferSyntaxUid);
  // A negative boundary asks the metadata loader to retain the complete file.
  if (isDeflatedSyntax(transferSyntaxUid)) return { position: -1 };
  const explicitVr = transferSyntaxUid !== IMPLICIT_VR_LITTLE_ENDIAN;
  const littleEndian = transferSyntaxUid !== EXPLICIT_VR_BIG_ENDIAN;

  yield* readDataElementsUntil(reader, opts.stopAtElement, {
    explicitVr,
    littleEndian,
    onDataElement: opts.onDataElement,
    keepsValue: opts.keepsValue,
  });

  return { position: reader.position };
}

export const createDicomParser = (callbacks: ReadDicomOptions) => {
  const parse = asCoroutine(readDicomUntilPixelData(callbacks));
  return (chunk: Uint8Array) => readingNested(() => parse(chunk));
};
