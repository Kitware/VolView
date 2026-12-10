import { toAscii } from '../utils';

/**
 * How a DICOM byte stream opens.
 *
 * Part 10 puts 128 bytes of preamble and the letters DICM before the file meta
 * information, but files written without them are common enough that GDCM
 * reads them, so the opening is sniffed rather than required: the file meta
 * information may start at the first byte, or the data set itself may follow
 * the preamble or start at the first byte, with nothing to name its transfer
 * syntax but the shape of its first element.
 */
const PREAMBLE_LENGTH = 128;
const DICOM_PREFIX = 'DICM';
/** The bytes a Part 10 file spends before its first element. */
export const PART_10_HEADER_LENGTH = PREAMBLE_LENGTH + DICOM_PREFIX.length;

export const IMPLICIT_VR_LITTLE_ENDIAN = '1.2.840.10008.1.2';
export const EXPLICIT_VR_LITTLE_ENDIAN = '1.2.840.10008.1.2.1';
export const EXPLICIT_VR_BIG_ENDIAN = '1.2.840.10008.1.2.2';
export const DEFLATED_EXPLICIT_VR_LITTLE_ENDIAN = '1.2.840.10008.1.2.1.99';

/** Syntaxes whose data set is deflated after the file meta information. */
const DEFLATED_SYNTAXES = new Set([
  DEFLATED_EXPLICIT_VR_LITTLE_ENDIAN,
  // JPIP Referenced Deflate and JPIP HTJ2K Referenced Deflate
  '1.2.840.10008.1.2.4.95',
  '1.2.840.10008.1.2.4.205',
]);

export const isDeflatedSyntax = (transferSyntaxUid: string) =>
  DEFLATED_SYNTAXES.has(transferSyntaxUid);

/** The length field of a value whose end a delimiter marks. */
export const UNDEFINED_LENGTH = 0xffffffff;

export type DicomTag = readonly [group: number, element: number];

export const ITEM_TAG: DicomTag = [0xfffe, 0xe000];
export const ITEM_DELIMITER_TAG: DicomTag = [0xfffe, 0xe00d];
export const SEQUENCE_DELIMITER_TAG: DicomTag = [0xfffe, 0xe0dd];
export const PIXEL_DATA_TAG: DicomTag = [0x7fe0, 0x0010];
export const TRANSFER_SYNTAX_UID_TAG: DicomTag = [0x0002, 0x0010];

/** An item's tag and 32 bit length. */
export const ITEM_HEAD_LENGTH = 8;

export const isTag = (tag: DicomTag, group: number, element: number) =>
  group === tag[0] && element === tag[1];

/** A group or element number as four upper case hexadecimal digits. */
export const hex4 = (value: number) =>
  value.toString(16).padStart(4, '0').toUpperCase();

/** A tag as messages name it: `(GGGG,EEEE)`. */
export const tagName = (group: number, element: number) =>
  `(${hex4(group)},${hex4(element)})`;

/** A stack overflow, as V8 and WebKit (RangeError) or Gecko report one. */
const overflowsStack = (error: unknown) =>
  error instanceof Error &&
  ((error instanceof RangeError && /call stack/i.test(error.message)) ||
    (error.name === 'InternalError' && /recursion/i.test(error.message)));

/**
 * Runs a read that recurses into sequences, naming a stack overflow, which
 * nesting deep enough causes, as such.
 */
export function readingNested<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (overflowsStack(error))
      throw new Error('Sequences are nested too deeply to read');
    throw error;
  }
}

export type DicomLayout = {
  /** 128 bytes of preamble and the letters DICM open the file. */
  preamble: boolean;
  /** File meta information precedes the data set. */
  fileMeta: boolean;
};

export const FILE_META_GROUP = 0x0002;

/**
 * The groups a bare data set opens with. Every SOP instance carries a SOP
 * Class UID in group 0008, so only a private group (0003, 0005, 0007) can sort
 * ahead of it. Bytes that open with any other group are not a data set, and
 * reading them as one would take arbitrary noise for a header.
 */
const FIRST_DATA_SET_GROUPS = new Set([0x0003, 0x0005, 0x0007, 0x0008]);

/** The bytes needed to judge one element's tag and, in explicit VR, its VR. */
export const ELEMENT_HEAD_LENGTH = 6;

/** The bytes `sniffDicomLayout` judges: a Part 10 header and one element. */
export const LAYOUT_HEAD_LENGTH = PART_10_HEADER_LENGTH + ELEMENT_HEAD_LENGTH;

// prettier-ignore
const VRS = new Set([
  'AE', 'AS', 'AT', 'CS', 'DA', 'DS', 'DT', 'FD', 'FL', 'IS', 'LO', 'LT', 'OB',
  'OD', 'OF', 'OL', 'OV', 'OW', 'PN', 'SH', 'SL', 'SQ', 'SS', 'ST', 'SV', 'TM',
  'UC', 'UI', 'UL', 'UN', 'UR', 'US', 'UT', 'UV',
]);

/**
 * VRs whose explicit form has a 16 bit length. Every other VR, an unknown one
 * included, has two reserved bytes and a 32 bit length, as dcmjs reads it.
 * https://dicom.nema.org/medical/dicom/current/output/chtml/part05/chapter_7.html#sect_7.1.2
 */
// prettier-ignore
export const SHORT_LENGTH_VRS = new Set([
  'AE', 'AS', 'AT', 'CS', 'DA', 'DS', 'DT', 'FL', 'FD', 'IS', 'LO', 'LT', 'PN',
  'SH', 'SL', 'SS', 'ST', 'TM', 'UI', 'UL', 'US',
]);

const littleEndianGroup = (head: Uint8Array) => head[0] | (head[1] << 8);

/** Whether the two bytes after the first tag spell a VR, as explicit VR does. */
export const opensWithVr = (head: Uint8Array) =>
  VRS.has(toAscii(head.subarray(4, ELEMENT_HEAD_LENGTH)));

const isUpperCaseLetter = (byte: number) => byte >= 0x41 && byte <= 0x5a;

/**
 * Whether a sequence item's elements are in explicit VR, decided as pydicom 3
 * decides it (`filereader._is_implicit_vr`). An item of an implicit VR
 * sequence is implicit: a sequence never switches to explicit VR, and a length
 * of 16705 bytes or more can spell a VR in the bytes after the tag. Some
 * writers put implicit VR items in an explicit VR sequence, which the item's
 * first element shows when the two bytes after its tag are not two upper case
 * letters. `head` holds the start of that first element.
 */
export const itemIsExplicitVr = (
  sequenceExplicitVr: boolean,
  head: Uint8Array
) =>
  sequenceExplicitVr &&
  isUpperCaseLetter(head[4]) &&
  isUpperCaseLetter(head[5]);

/**
 * Reads how `head` opens. `head` should hold the first `LAYOUT_HEAD_LENGTH`
 * bytes of the file; fewer decide what they can. Throws when no reading fits,
 * since guessing past this point would parse noise as a header.
 */
export function sniffDicomLayout(head: Uint8Array) {
  const preamble =
    head.length >= PART_10_HEADER_LENGTH &&
    toAscii(head.subarray(PREAMBLE_LENGTH, PART_10_HEADER_LENGTH)) ===
      DICOM_PREFIX;
  const first = preamble ? head.subarray(PART_10_HEADER_LENGTH) : head;
  if (first.length < ELEMENT_HEAD_LENGTH)
    throw new Error('Not DICOM: too short to hold a data element');

  // Part 10 writes file meta information in explicit VR; some writers use
  // implicit VR, so either form opens with group 0002.
  const group = littleEndianGroup(first);
  if (group === FILE_META_GROUP) return { preamble, fileMeta: true };

  if (!FIRST_DATA_SET_GROUPS.has(group))
    throw new Error('Not DICOM: no file meta information or data set');

  return { preamble, fileMeta: false };
}

const NATIVE_LITTLE_ENDIAN_SYNTAXES = new Set([
  IMPLICIT_VR_LITTLE_ENDIAN,
  EXPLICIT_VR_LITTLE_ENDIAN,
]);

const isNativeLittleEndianSyntax = (uid: string) =>
  NATIVE_LITTLE_ENDIAN_SYNTAXES.has(uid);

/**
 * The syntax a data set is read in, given the head of its first element: the
 * one its file meta information names, unless none is named or the named one
 * is a native little endian syntax the element shows the other VR form of, as
 * some writers produce.
 */
export const dataSetSyntax = (named: string | undefined, head: Uint8Array) => {
  if (named !== undefined && !isNativeLittleEndianSyntax(named)) return named;
  return opensWithVr(head)
    ? EXPLICIT_VR_LITTLE_ENDIAN
    : IMPLICIT_VR_LITTLE_ENDIAN;
};
