import {
  hex4,
  ParsedElement,
  ParsedValue,
  parseDicomElements,
} from './dcmjsParser';
import { trimDicomPadding } from '../utils';
import {
  CHARSET_VRS,
  characterSetDecoder,
  VALUE_DELIMITER,
} from './dicomCharacterSet';

const SPECIFIC_CHARACTER_SET = '00080005';

/** A tag as `ggggeeee` in upper case hexadecimal. */
type DicomTagKey = string;

type AttributeTag = { group: number; element: number };

/** Text VRs of value multiplicity 1, whose backslash is a character. */
const SINGLE_VALUED_TEXT_VRS = new Set(['LT', 'ST', 'UT']);

type DicomValues =
  /** A text VR, one entry per value, with the Specific Character Set applied. */
  | { kind: 'text'; values: string[] }
  /** A binary numeric VR. */
  | { kind: 'number'; values: number[] }
  /** AT, each value a referenced tag. */
  | { kind: 'attributeTag'; values: AttributeTag[] }
  /** SQ, one data set per item. */
  | { kind: 'sequence'; items: DicomDataset[] }
  /** A buffer VR. */
  | { kind: 'bytes'; values: Uint8Array[] }
  /** An element whose header was read and whose value was not. */
  | { kind: 'unread'; bytes: Uint8Array; reason: string };

export type DicomElement = {
  tag: DicomTagKey;
  group: number;
  element: number;
  vr: string;
  values: DicomValues;
};

export type DicomDataset = {
  /** Elements in the order the parser reported them. */
  elements: DicomElement[];
  /** (0008,0005) as this data set declares it, absent when it declares none. */
  specificCharacterSet?: string[];
};

const tagKey = (group: number, element: number) =>
  `${hex4(group)}${hex4(element)}`;

type ElementIndex = Readonly<{
  elements: DicomElement[];
  length: number;
  byTag: Map<DicomTagKey, DicomElement>;
}>;

// Kept off the data set so it is never cloned to a worker with it.
const elementIndexes = new WeakMap<DicomDataset, ElementIndex>();

const indexElements = (elements: DicomElement[]): ElementIndex => ({
  elements,
  length: elements.length,
  // Reversed so the first of a repeated tag wins, as a search from the front finds it.
  byTag: new Map(
    elements.map((element) => [element.tag, element] as const).reverse()
  ),
});

/** The first element with this tag, from an index rebuilt when `elements` changes. */
export function findElement(dataset: DicomDataset, tag: DicomTagKey) {
  const { elements } = dataset;
  const cached = elementIndexes.get(dataset);
  const index =
    cached?.elements === elements && cached.length === elements.length
      ? cached
      : indexElements(elements);
  if (index !== cached) elementIndexes.set(dataset, index);
  return index.byTag.get(tag);
}

export function sequenceItems(dataset: DicomDataset, tag: DicomTagKey) {
  const values = findElement(dataset, tag)?.values;
  return values?.kind === 'sequence' ? values.items : [];
}

const isText = (value: ParsedValue): value is string =>
  typeof value === 'string';

const isNumber = (value: ParsedValue): value is number =>
  typeof value === 'number';

const isBytes = (value: ParsedValue): value is Uint8Array =>
  value instanceof Uint8Array;

const attributeTagOf = (packed: number) => ({
  group: packed >>> 16,
  element: packed & 0xffff,
});

type CharacterSetDecoder = ReturnType<typeof characterSetDecoder>;

/**
 * dcmjs splits a value on every 0x5c byte, which GB18030, GBK and ISO 2022
 * write inside multibyte characters, so a value the character set reaches is
 * put back together and separated again once its characters are known.
 */
const textValues = (
  vr: string,
  values: string[],
  decode: CharacterSetDecoder
) => {
  if (!CHARSET_VRS.has(vr) || values.length === 0) return values;
  const raw = values.join(VALUE_DELIMITER);
  return SINGLE_VALUED_TEXT_VRS.has(vr)
    ? [decode.value(raw)]
    : decode.values(raw, vr);
};

const classifiedValues = (
  vr: string,
  values: ParsedValue[],
  decode: CharacterSetDecoder
): DicomValues => {
  if (vr === 'AT' && values.every(isNumber))
    return { kind: 'attributeTag', values: values.map(attributeTagOf) };
  if (values.every(isText))
    return { kind: 'text', values: textValues(vr, values, decode) };
  if (values.every(isNumber)) return { kind: 'number', values };
  if (values.every(isBytes)) return { kind: 'bytes', values };
  return {
    kind: 'unread',
    bytes: new Uint8Array(0),
    reason: `mixed value types for VR ${vr}`,
  };
};

const elementValues = (
  parsed: ParsedElement,
  decode: CharacterSetDecoder,
  charset: string[] | undefined
): DicomValues => {
  if (parsed.unread)
    return {
      kind: 'unread',
      bytes: parsed.unread.bytes,
      reason: parsed.unread.reason,
    };
  if (parsed.items)
    return {
      kind: 'sequence',
      items: parsed.items.map((item) => buildDataset(item, charset, decode)),
    };
  return classifiedValues(parsed.vr, parsed.values, decode);
};

const buildElement = (
  parsed: ParsedElement,
  decode: CharacterSetDecoder,
  charset: string[] | undefined
): DicomElement => ({
  tag: tagKey(parsed.group, parsed.element),
  group: parsed.group,
  element: parsed.element,
  vr: parsed.vr,
  values: elementValues(parsed, decode, charset),
});

// The declared set is the values the data set itself wrote, so a data set that
// declares none stays distinguishable from one that declares the default.
const declaredCharacterSet = (elements: ParsedElement[]) => {
  const found = elements.find(
    (element) =>
      tagKey(element.group, element.element) === SPECIFIC_CHARACTER_SET
  );
  return found ? found.values.filter(isText).map(trimDicomPadding) : undefined;
};

function buildDataset(
  elements: ParsedElement[],
  inherited: string[] | undefined,
  inheritedDecoder?: CharacterSetDecoder
): DicomDataset {
  const declared = declaredCharacterSet(elements);
  const charset = declared ?? inherited;
  const decode =
    declared === undefined && inheritedDecoder
      ? inheritedDecoder
      : characterSetDecoder(charset ?? []);
  return {
    elements: elements.map((element) => buildElement(element, decode, charset)),
    specificCharacterSet: declared,
  };
}

/**
 * Reads a header into a standards-shaped data set: every element before Pixel
 * Data keeps its tag, VR, value multiplicity and nested items. Nothing missing
 * is filled in.
 */
export const readDicomDataset = (bytes: Uint8Array) =>
  buildDataset(parseDicomElements(bytes), undefined);

/** Image loading uses public attributes; private payloads stay in the source. */
const publicElements = (elements: ParsedElement[]): ParsedElement[] =>
  elements
    .filter(({ group }) => (group & 1) === 0)
    .map((element) =>
      element.items
        ? { ...element, items: element.items.map(publicElements) }
        : element
    );

/** The data set an instance carries, filtered before it is built. */
export const readPublicDataset = (bytes: Uint8Array) =>
  buildDataset(publicElements(parseDicomElements(bytes)), undefined);

type UnreadElement = { tag: DicomTagKey; reason: string };

/** Every element, at any depth, whose value could not be read. */
export const unreadElements = (dataset: DicomDataset): UnreadElement[] =>
  dataset.elements.flatMap(({ tag, values }) => {
    if (values.kind === 'unread') return [{ tag, reason: values.reason }];
    if (values.kind === 'sequence') return values.items.flatMap(unreadElements);
    return [];
  });
