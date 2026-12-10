import type { DicomDataset, DicomElement } from './dicomDataset';
import { datasetNumber, getDatasetTag } from './datasetAccess';
import { Tags } from './dicomTags';
import { dataViewOf, dicomNumberParts } from '../utils';

/** The most entries a LUT Descriptor declares, which it writes as 0. */
export const MOST_ENTRIES = 2 ** 16;

export type LutDescriptor = Readonly<{
  /** How many entries the table holds. */
  entries: number;
  /** The stored value the first entry stands for, as the file wrote it. */
  first: number;
  /** Bits of each entry. */
  bits: number;
}>;

/** What a LUT Descriptor declares: undefined where it lacks a value. */
export type DeclaredLut = Partial<LutDescriptor>;

const finite = (value: number | undefined) =>
  value !== undefined && Number.isFinite(value) ? value : undefined;

/**
 * The values a LUT Descriptor declares, each undefined where the descriptor is
 * absent, too short, or holds no number there. The entry count is unsigned
 * even in an SS element, and 0 stands for 65536, as pydicom reads it.
 */
export function readLutDescriptor(
  dataset: DicomDataset | undefined,
  tag: string
): DeclaredLut {
  const [count, first, bits] = dicomNumberParts(
    getDatasetTag(dataset, tag),
    3
  ).map(finite);
  const entries =
    count === undefined
      ? undefined
      : (count < 0 ? count + 0x10000 : count) || MOST_ENTRIES;
  return { entries, first, bits };
}

/**
 * A descriptor's first mapped value, signed where it was read as SS or where
 * the pixels are signed. Pixel Representation decides its VR (PS3.3
 * C.7.6.3.1.5 and C.11.1.1.1), so a US value past 0x7fff over signed pixels
 * is negative.
 */
export const firstMappedOf = (dataset: DicomDataset, first: number) =>
  datasetNumber(dataset, Tags.PixelRepresentation) === 1 && first > 0x7fff
    ? first - 0x10000
    : first;

/** 16 bit LUT Data words; `entries` defaults to every whole word. */
export const lutWords = (
  bytes: Uint8Array,
  littleEndian: boolean,
  entries = bytes.length >> 1
) => {
  const view = dataViewOf(bytes);
  return Uint16Array.from({ length: entries }, (_, index) =>
    view.getUint16(index * 2, littleEndian)
  );
};

// One byte an entry, paired in OW words that big endian stores swapped.
const narrowTableValues = (
  bytes: Uint8Array,
  entries: number,
  littleEndian: boolean
) =>
  Uint16Array.from(bytes.subarray(0, entries), (byte, index) =>
    littleEndian ? byte : bytes[index ^ 1]
  );

/** The bytes of a LUT Data element, or undefined when it holds none. */
export const lutBytes = (element: DicomElement | undefined) => {
  const data = element?.values;
  return data?.kind === 'bytes' ? data.values[0] : undefined;
};

// An odd count of byte entries pads its OW value with one byte.
const paddedBytes = (bytes: Uint8Array, entries: number) =>
  bytes.length === entries + 1 && entries % 2 === 1;

const byteEntriesHeld = (bytes: Uint8Array, entries: number) =>
  paddedBytes(bytes, entries) ? entries : bytes.length;

/**
 * Whether OW data holds a word an entry: always when it has two bytes for
 * each, and otherwise unless 8 bit entries are declared or it is exactly
 * one byte an entry, so a short table of words still reads as words.
 */
const holdsWords = (bytes: Uint8Array, entries: number, bits?: number) =>
  bytes.length >= entries * 2 ||
  !(bits === 8 || bytes.length === entries || paddedBytes(bytes, entries));

/**
 * Bits of each entry LUT Data holds when read with `entries` and no declared
 * bit depth, as `readLutTable` reads it: 8 where OW data holds one a byte,
 * else 16, as US values and segmented data do. Without a count, OW data holds
 * one a word.
 */
export function lutDataBits(
  element: DicomElement | undefined,
  entries?: number
) {
  const bytes = lutBytes(element);
  return bytes && entries !== undefined && !holdsWords(bytes, entries) ? 8 : 16;
}

export type LutTable = Readonly<{
  values: Uint16Array;
  /** Whether the file holds each entry in 16 bits. */
  wide: boolean;
  /** How many entries the data holds, whatever count it is read with. */
  held: number;
}>;

/**
 * LUT Data as at most `entries` unsigned values; without a count, as every
 * entry it holds up to 65536, a byte each at 8 bits an entry and a word each
 * otherwise. OW data shorter than two bytes an entry holds one byte an entry
 * when 8 bit entries are declared or it is exactly a byte an entry (with the
 * pad byte of an odd count); else it is a short table of words. Data past the
 * last entry is dropped, as pydicom's lookup clips there; a short table keeps
 * what it holds, and its last value stands for the entries it lacks.
 */
export function readLutTable(
  element: DicomElement | undefined,
  { entries, bits }: DeclaredLut,
  littleEndian: boolean
): LutTable | undefined {
  const data = element?.values;
  if (data?.kind === 'number')
    return {
      values: Uint16Array.from(data.values.slice(0, entries ?? MOST_ENTRIES)),
      wide: true,
      held: data.values.length,
    };
  const bytes = lutBytes(element);
  if (!bytes) return undefined;
  const count =
    entries ??
    Math.min(bits === 8 ? bytes.length : bytes.length >> 1, MOST_ENTRIES);
  return holdsWords(bytes, count, bits)
    ? {
        values: lutWords(
          bytes,
          littleEndian,
          Math.min(count, bytes.length >> 1)
        ),
        wide: true,
        held: bytes.length >> 1,
      }
    : {
        values: narrowTableValues(bytes, count, littleEndian),
        wide: false,
        held: byteEntriesHeld(bytes, count),
      };
}

/** A warning for the user, as [title, details]. */
export type LutWarning = readonly [string, string];

const PARTS = ['entries', 'first', 'bits'] as const;
type Part = (typeof PARTS)[number];

const PART_NAMES: Record<Part, string> = {
  entries: 'entry count',
  first: 'first mapped value',
  bits: 'bit depth',
};

const ASSUMED: Record<Part, (used: LutDescriptor) => string> = {
  entries: ({ entries }) => `${entries} entries (the length of the table)`,
  first: ({ first }) => `a first mapped value of ${first}`,
  bits: ({ bits }) => `${bits} bit entries (as the table holds them)`,
};

const listOf = (items: readonly string[]) =>
  items.length < 2
    ? items.join('')
    : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;

const lackedParts = (declared: DeclaredLut) =>
  PARTS.filter((part) => declared[part] === undefined);

/** "lacks a usable entry count and bit depth", naming what `declared` lacks. */
export const lacking = (declared: DeclaredLut) =>
  `lacks a usable ${listOf(lackedParts(declared).map((part) => PART_NAMES[part]))}`;

/**
 * A warning that the `name` Descriptor lacked values that `used` fills in,
 * and what was `done` with them; none when it lacked nothing.
 */
export function inferredDescriptorWarnings(
  name: string,
  declared: DeclaredLut,
  used: LutDescriptor,
  done: string
): LutWarning[] {
  const lacked = lackedParts(declared);
  if (lacked.length === 0) return [];
  return [
    [
      'Incomplete lookup table descriptor',
      `The ${name} Descriptor ${lacking(declared)}. ${done} assuming ` +
        `${listOf(lacked.map((part) => ASSUMED[part](used)))}.`,
    ],
  ];
}

/** Tables of one kind, as "Red" and "Green" of "Palette Color LUT". */
type TableNames = Readonly<{ names: readonly string[]; noun: string }>;

/**
 * A warning that the named tables each hold `held` entries where
 * `declaredBy` declares `entries`; none when they agree. Entries past the
 * count are ignored, and a short table's last entry stands for the rest.
 */
export function lengthWarnings(
  { names, noun }: TableNames,
  held: number,
  entries: number,
  declaredBy: string
): LutWarning[] {
  if (held === entries || names.length === 0) return [];
  const tables =
    names.length === 1
      ? `The ${names[0]} ${noun} holds`
      : `The ${listOf(names)} ${noun}s each hold`;
  const outcome =
    held > entries
      ? `Entries after the first ${entries} were ignored.`
      : 'Stored values past the last entry were given the last entry.';
  return [
    [
      'Lookup table length mismatch',
      `${tables} ${held} ${held === 1 ? 'entry' : 'entries'} where ` +
        `${declaredBy} declares ${entries}. ${outcome}`,
    ],
  ];
}
