import type { ParsedElement, ParsedValue } from './dcmjsParser';
import { stripPadding, trimDicomPadding } from '../utils';
import { isTag } from './dicomLayout';
import { LUT_DATA_TAGS } from './dicomTags';
import {
  CHARSET_VRS,
  characterSetDecoder,
  VALUE_DELIMITER,
} from './dicomCharacterSet';

const SPECIFIC_CHARACTER_SET = [0x0008, 0x0005] as const;

/** A tag as `ggggeeee` in upper case hexadecimal. */
type DicomTagKey = string;

type AttributeTag = { group: number; element: number };

/** Text VRs of value multiplicity 1, whose backslash is a character. */
const SINGLE_VALUED_TEXT_VRS = new Set(['LT', 'ST', 'UT']);

type DicomValues =
  /**
   * A text VR, one entry per value, with the Specific Character Set applied
   * and the padding stripped.
   */
  | { kind: 'text'; values: string[] }
  /** A binary numeric VR. */
  | { kind: 'number'; values: number[] }
  /** AT, each value a referenced tag. */
  | { kind: 'attributeTag'; values: AttributeTag[] }
  /** SQ, one data set per item. */
  | { kind: 'sequence'; items: DicomDataset[] }
  /** A buffer VR that a reader decodes: palette and LUT data. */
  | { kind: 'bytes'; values: Uint8Array[] }
  /** Any other buffer VR, whose bytes stay in the source. */
  | { kind: 'omitted'; byteLength: number }
  /** An element whose header was read and whose value was not. */
  | { kind: 'unread'; reason: string };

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

type ElementIndex = Readonly<{
  elements: DicomElement[];
  length: number;
  byTag: Map<DicomTagKey, DicomElement>;
}>;

// Kept off the data set so it is never cloned to a worker with it.
const elementIndexes = new WeakMap<DicomDataset, ElementIndex>();

const indexElements = (elements: DicomElement[]) => ({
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

// Lookup table data is the only buffer a reader decodes.
const bytesValues = (tag: DicomTagKey, values: Uint8Array[]): DicomValues =>
  LUT_DATA_TAGS.has(tag)
    ? { kind: 'bytes', values }
    : {
        kind: 'omitted',
        byteLength: values.reduce((total, value) => total + value.length, 0),
      };

const attributeTagOf = (packed: number) => ({
  group: packed >>> 16,
  element: packed & 0xffff,
});

type CharacterSetDecoder = ReturnType<typeof characterSetDecoder>;

/** Which parsed elements a data set keeps, in it and in every item it holds. */
type ElementFilter = (element: ParsedElement) => boolean;

export const everyElement: ElementFilter = () => true;

/** Image loading uses public attributes; private payloads stay in the source. */
export const isPublic: ElementFilter = ({ group }) => (group & 1) === 0;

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
  tag: DicomTagKey,
  vr: string,
  values: ParsedValue[],
  decode: CharacterSetDecoder
): DicomValues => {
  if (vr === 'AT' && values.every(isNumber))
    return { kind: 'attributeTag', values: values.map(attributeTagOf) };
  if (values.every(isText))
    return {
      kind: 'text',
      values: textValues(vr, values, decode).map((value) =>
        stripPadding(vr, value)
      ),
    };
  if (values.every(isNumber)) return { kind: 'number', values };
  if (values.every(isBytes)) return bytesValues(tag, values);
  return { kind: 'unread', reason: `mixed value types for VR ${vr}` };
};

const elementValues = (
  parsed: ParsedElement,
  keep: ElementFilter,
  decode: CharacterSetDecoder
): DicomValues => {
  if (parsed.unread) return { kind: 'unread', reason: parsed.unread.reason };
  if (parsed.items)
    return {
      kind: 'sequence',
      items: parsed.items.map((item) => buildDataset(item, keep, decode)),
    };
  return classifiedValues(parsed.tag, parsed.vr, parsed.values, decode);
};

const buildElement = (
  parsed: ParsedElement,
  keep: ElementFilter,
  decode: CharacterSetDecoder
): DicomElement => ({
  tag: parsed.tag,
  group: parsed.group,
  element: parsed.element,
  vr: parsed.vr,
  values: elementValues(parsed, keep, decode),
});

// The declared set is the values the data set itself wrote, so a data set that
// declares none stays distinguishable from one that declares the default. It
// is read before the text is classified, so it is trimmed here.
const declaredCharacterSet = (elements: ParsedElement[]) => {
  const found = elements.find(({ group, element }) =>
    isTag(SPECIFIC_CHARACTER_SET, group, element)
  );
  return found ? found.values.filter(isText).map(trimDicomPadding) : undefined;
};

/** A sequence item that declares no character set decodes as its parent does. */
export function buildDataset(
  parsed: ParsedElement[],
  keep: ElementFilter,
  inheritedDecoder?: CharacterSetDecoder
): DicomDataset {
  const elements = parsed.filter(keep);
  const declared = declaredCharacterSet(elements);
  const decode =
    declared === undefined && inheritedDecoder
      ? inheritedDecoder
      : characterSetDecoder(declared ?? []);
  return {
    elements: elements.map((element) => buildElement(element, keep, decode)),
    specificCharacterSet: declared,
  };
}

type UnreadElement = { tag: DicomTagKey; reason: string };

/** Every element, at any depth, whose value could not be read. */
export const unreadElements = (dataset: DicomDataset): UnreadElement[] =>
  dataset.elements.flatMap(({ tag, values }) => {
    if (values.kind === 'unread') return [{ tag, reason: values.reason }];
    if (values.kind === 'sequence') return values.items.flatMap(unreadElements);
    return [];
  });
