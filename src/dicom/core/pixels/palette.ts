import type { DicomDataset } from '../metadata/dicomDataset';
import { findElement } from '../metadata/dicomDataset';
import { Tags } from '../metadata/dicomTags';
import {
  firstMappedOf,
  inferredDescriptorWarnings,
  lengthWarnings,
  lutBytes,
  lutWords,
  MOST_ENTRIES,
  readLutDescriptor,
  readLutTable,
  type DeclaredLut,
  type LutDescriptor,
  type LutTable,
  type LutWarning,
} from '../metadata/lutData';
import { paletteSampleBits } from '../volume/pixelFormat';

/** Red, green and blue tables that turn a stored value into a color. */
export type Palette = Readonly<{
  /** The stored value the first entry of each table stands for. */
  firstMapped: number;
  /** Bits of each color sample the lookup yields. */
  bits: 8 | 16;
  tables: readonly [Uint16Array, Uint16Array, Uint16Array];
}>;

// Every channel looks its entries up as the red descriptor declares them.
const CHANNELS = [
  {
    name: 'Red',
    data: Tags.RedPaletteColorLUTData,
    segmented: Tags.SegmentedRedPaletteColorLUTData,
  },
  {
    name: 'Green',
    data: Tags.GreenPaletteColorLUTData,
    segmented: Tags.SegmentedGreenPaletteColorLUTData,
  },
  {
    name: 'Blue',
    data: Tags.BluePaletteColorLUTData,
    segmented: Tags.SegmentedBluePaletteColorLUTData,
  },
];

// Rounds halves to even, as the reference expansion of a linear segment does.
const roundHalfEven = (value: number) => {
  const floor = Math.floor(value);
  const rest = value - floor;
  if (rest !== 0.5) return Math.round(value);
  return floor % 2 === 0 ? floor : floor + 1;
};

// A run that replays itself recurses until the stack runs out.
const MOST_NESTING = 64;

// Counted across nested runs, so runs that replay runs stay bounded.
type Expansion = { expanded: number[]; segmentsRead: number; depth: number };

/** Appends one segment's values and returns how many table values it took. */
type Segment = (
  data: ArrayLike<number>,
  at: number,
  expansion: Expansion
) => number;

const discrete: Segment = (data, at, { expanded }) => {
  const length = data[at + 1];
  for (let index = 0; index < length; index += 1)
    expanded.push(data[at + 2 + index]);
  return 2 + length;
};

// A ramp from the last value to the one given, which cannot open a table.
const linear: Segment = (data, at, { expanded }) => {
  if (expanded.length === 0)
    throw new Error('A segmented palette starts with a linear segment');
  const length = data[at + 1];
  const from = expanded[expanded.length - 1];
  const to = data[at + 2];
  const step = (to - from) / length;
  for (let index = 1; index <= length; index += 1)
    expanded.push(index === length ? to : roundHalfEven(from + step * index));
  return 3;
};

// Repeats a run of earlier segments, found by a 32 bit byte offset in two words.
const indirect: Segment = (data, at, expansion) => {
  const start = ((data[at + 3] << 16) | data[at + 2]) >>> 1;
  expansion.depth += 1;
  if (expansion.depth > MOST_NESTING)
    throw new Error(
      `A segmented palette nests indirect segments more than ${MOST_NESTING} deep`
    );
  expandRun(data, start, data[at + 1], expansion);
  expansion.depth -= 1;
  return 4;
};

const SEGMENTS: Segment[] = [discrete, linear, indirect];

function expandRun(
  data: ArrayLike<number>,
  start: number,
  segments: number,
  expansion: Expansion
) {
  let at = start;
  // A segment is longer than two values, so a trailing pad is not one.
  for (let read = 0; read < segments && at + 1 < data.length; read += 1) {
    expansion.segmentsRead += 1;
    if (expansion.segmentsRead > MOST_ENTRIES)
      throw new Error(
        `A segmented palette replays more than ${MOST_ENTRIES} segments`
      );
    const segment = SEGMENTS[data[at]];
    if (!segment)
      throw new Error(`Segmented palette opcode ${data[at]} is not defined`);
    at += segment(data, at, expansion);
    if (expansion.expanded.length > MOST_ENTRIES)
      throw new Error(
        `A segmented palette expands past ${MOST_ENTRIES} entries`
      );
  }
}

/** Expands Segmented Palette Color Lookup Table Data (PS3.3 C.7.9.2). */
export function expandSegmentedTable(data: ArrayLike<number>) {
  const expansion: Expansion = { expanded: [], segmentsRead: 0, depth: 0 };
  expandRun(data, 0, Infinity, expansion);
  return expansion.expanded;
}

/** A channel's table, from its plain data or else its segmented data. */
function readTable(
  dataset: DicomDataset,
  channel: (typeof CHANNELS)[number],
  declared: DeclaredLut,
  littleEndian: boolean
): LutTable | undefined {
  const plain = readLutTable(
    findElement(dataset, channel.data),
    declared,
    littleEndian
  );
  if (plain) return plain;
  const data = lutBytes(findElement(dataset, channel.segmented));
  if (!data) return undefined;
  const expanded = expandSegmentedTable(lutWords(data, littleEndian));
  return {
    values: Uint16Array.from(expanded.slice(0, declared.entries)),
    wide: true,
    held: expanded.length,
  };
}

/**
 * Every channel's table, looked up as the red descriptor declares, with what
 * that descriptor lacks read from the red table: its length, a first mapped
 * value of 0, and 8 or 16 bits as it holds an entry in a byte or a word.
 * Undefined unless every table holds an entry.
 */
function readTables(dataset: DicomDataset, littleEndian: boolean) {
  const declared = readLutDescriptor(
    dataset,
    Tags.RedPaletteColorLUTDescriptor
  );
  const [redChannel, ...others] = CHANNELS;
  const red = readTable(dataset, redChannel, declared, littleEndian);
  if (!red) return undefined;
  const entries = declared.entries ?? red.values.length;
  const tables = [
    red,
    ...others.map((channel) =>
      readTable(dataset, channel, { ...declared, entries }, littleEndian)
    ),
  ];
  const complete = (table?: LutTable): table is LutTable =>
    table !== undefined && table.values.length > 0;
  if (!tables.every(complete)) return undefined;
  const used: LutDescriptor = {
    entries,
    first: declared.first ?? 0,
    bits: declared.bits ?? (red.wide ? 16 : 8),
  };
  return { declared, used, tables };
}

/** The palette a PALETTE COLOR data set declares, or why it has none. */
export function readPalette(
  dataset: DicomDataset,
  littleEndian: boolean
): Palette | Readonly<{ missing: string }> {
  const bits = paletteSampleBits(dataset);
  if (bits === undefined) return { missing: 'Not a PALETTE COLOR image' };
  const read = readTables(dataset, littleEndian);
  if (!read) return { missing: 'Palette Color Lookup Table Data is missing' };
  const { declared, used, tables } = read;
  // 8 bit color is the high byte of entries that span 16 bits. Entries held
  // in 16 bits under a descriptor that does not declare 16 may be small
  // numbers or may span 16.
  const spans16 = tables.some(
    ({ values, wide }) =>
      wide && (declared.bits === 16 || values.some((value) => value > 0xff))
  );
  const [red, green, blue] = tables.map(({ values }) =>
    spans16 && bits === 8 ? values.map((value) => value >> 8) : values
  );
  return {
    firstMapped: firstMappedOf(dataset, used.first),
    bits: bits === 8 ? 8 : 16,
    tables: [red, green, blue],
  };
}

/**
 * What the user should hear about a palette that loads: values its red
 * descriptor lacked, and tables that hold more or fewer entries than it
 * declares. Each group of tables that hold alike is named once.
 */
export function paletteWarnings(
  dataset: DicomDataset,
  littleEndian: boolean
): LutWarning[] {
  let read: ReturnType<typeof readTables>;
  try {
    read = readTables(dataset, littleEndian);
  } catch {
    // A segmented table that cannot expand fails its decode, which says why.
    return [];
  }
  if (!read) return [];
  const { declared, used, tables } = read;
  const inferred = inferredDescriptorWarnings(
    'Red Palette Color LUT',
    declared,
    used,
    'Colors were looked up'
  );
  // A count read from the red table is what that table holds.
  if (declared.entries === undefined) return inferred;
  const namesByHeld = new Map<number, string[]>();
  tables.forEach(({ held }, channel) =>
    namesByHeld.set(held, [
      ...(namesByHeld.get(held) ?? []),
      CHANNELS[channel].name,
    ])
  );
  return [
    ...inferred,
    ...[...namesByHeld].flatMap(([held, names]) =>
      lengthWarnings(
        { names, noun: 'Palette Color LUT' },
        held,
        used.entries,
        'the Red Palette Color LUT Descriptor'
      )
    ),
  ];
}
