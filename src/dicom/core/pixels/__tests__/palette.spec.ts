import { describe, expect, it } from 'vitest';
import {
  expandSegmentedTable,
  paletteWarnings,
  readPalette,
  type Palette,
} from '../palette';
import {
  PALETTE_DATA,
  paletteElements,
  pixelInstance,
  SEGMENTED_PALETTE_DATA,
  wordBytes,
} from './pixelFixture';
import {
  EXPLICIT_LE,
  IMPLICIT_LE,
  type DataElement,
  type NativePixelOptions,
} from '@/tests/nativePixelDicom';

const tables = (...channels: number[][]) =>
  channels.map((channel) => Uint16Array.from(channel)) as [
    Uint16Array,
    Uint16Array,
    Uint16Array,
  ];

describe('expandSegmentedTable', () => {
  it.each([
    ['a discrete run', [0, 3, 7, 8, 9], [7, 8, 9]],
    ['a linear ramp from the last value', [0, 1, 20, 1, 2, 40], [20, 30, 40]],
    [
      'a ramp whose halves round to even',
      [0, 1, 0, 1, 2, 5, 1, 2, 8],
      [0, 2, 5, 6, 8],
    ],
    ['a falling ramp', [0, 1, 40, 1, 4, 0], [40, 30, 20, 10, 0]],
    [
      'an indirect segment repeating the two before it',
      [0, 2, 10, 20, 1, 2, 40, 2, 2, 0, 0],
      [10, 20, 30, 40, 10, 20, 30, 40],
    ],
    [
      'an indirect segment repeating one from a byte offset',
      [0, 1, 5, 0, 2, 6, 7, 2, 1, 6, 0],
      [5, 6, 7, 6, 7],
    ],
    ['a trailing pad word', [0, 1, 7, 0], [7]],
  ])('expands %s', (_name, data, expanded) => {
    expect(expandSegmentedTable(data)).toEqual(expanded);
  });

  it.each([
    ['a linear segment with nothing before it', [1, 2, 40], /starts with/],
    ['an undefined opcode', [0, 1, 7, 3, 1, 0], /opcode 3 is not defined/],
  ])('rejects %s', (_name, data, message) => {
    expect(() => expandSegmentedTable(data)).toThrow(message);
  });

  // Each indirect segment replays every segment before it, doubling the table.
  const replayingAll = (first: number, count: number) =>
    Array.from({ length: count }, (_, index) => [2, first + index, 0, 0]);

  it('refuses indirect segments that expand past 65536 entries', () => {
    const ramp = [0, 1, 7, 1, 4095, 9];
    const data = [ramp, replayingAll(2, 5)].flat(2);

    expect(() => expandSegmentedTable(data)).toThrow(/65536 entries/);
  });

  it('refuses indirect segments that replay more than 65536 segments', () => {
    const data = [[0, 0], replayingAll(1, 20)].flat(2);

    expect(() => expandSegmentedTable(data)).toThrow(/65536 segments/);
  });

  it('rejects an indirect segment that replays itself', () => {
    expect(() => expandSegmentedTable([0, 1, 5, 2, 1, 6, 0])).toThrow(
      'A segmented palette nests indirect segments more than 64 deep'
    );
  });
});

const paletteDataset = async (
  extra: DataElement[],
  options: NativePixelOptions = {}
) =>
  (
    await pixelInstance({
      bitsAllocated: 8,
      photometric: 'PALETTE COLOR',
      ...options,
      extra,
    })
  ).instance.dataset;

const readFrom = async (
  extra: DataElement[],
  options: NativePixelOptions = {}
) => readPalette(await paletteDataset(extra, options), true);

const sameInEachChannel = (words: number[]) => [words, words, words];

describe('readPalette', () => {
  it.each([
    [8, 8],
    [16, 8],
    [8, 16],
    [16, 16],
  ])(
    'reads entries held one to a byte as 8 bit color under a %i bit descriptor for %i bit pixels',
    async (entryBits, bitsAllocated) => {
      const bytes = [
        [10, 20, 30, 40],
        [11, 21, 31, 41],
        [12, 22, 32, 42],
      ];

      expect(
        await readFrom(
          paletteElements(
            [4, 0, entryBits],
            bytes.map((channel) => Uint8Array.from(channel))
          ),
          { bitsAllocated }
        )
      ).toEqual({ firstMapped: 0, bits: 8, tables: tables(...bytes) });
    }
  );

  it.each([
    [8, 8, [0x12, 0xab], [0x56, 0xef], [0x9a, 0x01]],
    [16, 16, [0x1234, 0xabcd], [0x5678, 0xef01], [0x9abc, 0x0123]],
  ])(
    'reads 16 bit entries for %i bit pixels as %i bit color',
    async (bitsAllocated, bits, ...channels) => {
      const words = [
        [0x1234, 0xabcd],
        [0x5678, 0xef01],
        [0x9abc, 0x0123],
      ];

      expect(
        await readFrom(
          paletteElements(
            [2, 5, 16],
            words.map((channel) => wordBytes(channel))
          ),
          { bitsAllocated }
        )
      ).toEqual({ firstMapped: 5, bits, tables: tables(...channels) });
    }
  );

  it.each([
    ['8 bit entries an 8 bit descriptor holds in words', 8, [0xab, 0xcd]],
    ['the high byte once a 16 bit descriptor says so', 16, [0, 0]],
  ])('gives 8 bit pixels %s', async (_name, entryBits, entries) => {
    const palette = await readFrom(
      paletteElements(
        [2, 0, entryBits],
        sameInEachChannel([0x00ab, 0x00cd]).map((channel) => wordBytes(channel))
      )
    );

    expect(palette).toMatchObject({
      bits: 8,
      tables: tables(...sameInEachChannel(entries)),
    });
  });

  it.each([8, 16])(
    'gives %i bit pixels the high byte once an entry of an 8 bit descriptor passes 255',
    async (bitsAllocated) => {
      const palette = await readFrom(
        paletteElements(
          [2, 0, 8],
          [
            [0x12ab, 0x00cd],
            [1, 2],
            [3, 4],
          ].map((channel) => wordBytes(channel))
        ),
        { bitsAllocated }
      );

      expect(palette).toMatchObject({
        bits: 8,
        tables: tables([0x12, 0], [0, 0], [0, 0]),
      });
    }
  );

  it.each([
    ['as negative for signed pixels in Implicit VR', IMPLICIT_LE, 1, -2],
    ['as negative for signed pixels in Explicit VR', EXPLICIT_LE, 1, -2],
    ['as it is for unsigned pixels', IMPLICIT_LE, 0, 0xfffe],
  ])(
    'reads a first mapped value past 0x7fff %s',
    async (_name, transferSyntaxUid, pixelRepresentation, firstMapped) => {
      const palette = await readFrom(
        paletteElements(
          [4, 0xfffe, 8],
          sameInEachChannel([10, 20, 30, 40]).map((channel) =>
            Uint8Array.from(channel)
          )
        ),
        { transferSyntaxUid, pixelRepresentation }
      );

      expect(palette).toMatchObject({ firstMapped });
    }
  );

  it('expands segmented tables', async () => {
    const segments = [
      [0, 1, 0x0100, 1, 3, 0x0400],
      [0, 4, 1, 2, 3, 4],
      [0, 2, 9, 8, 2, 1, 0, 0],
    ];

    expect(
      await readFrom(
        paletteElements(
          [4, 0, 16],
          segments.map((channel) => wordBytes(channel)),
          SEGMENTED_PALETTE_DATA
        ),
        { bitsAllocated: 16 }
      )
    ).toEqual({
      firstMapped: 0,
      bits: 16,
      tables: tables(
        [0x0100, 0x0200, 0x0300, 0x0400],
        [1, 2, 3, 4],
        [9, 8, 9, 8]
      ),
    });
  });

  // pydicom clips a lookup at the last entry its descriptor declares.
  it.each([
    ['plain', PALETTE_DATA, [0x1000, 0x2000, 0x3000]],
    ['segmented', SEGMENTED_PALETTE_DATA, [0, 3, 0x1000, 0x2000, 0x3000]],
  ])(
    'drops %s entries past the declared count',
    async (_name, dataTag, words) => {
      const palette = (await readFrom(
        paletteElements(
          [2, 0, 16],
          sameInEachChannel(words).map((channel) => wordBytes(channel)),
          dataTag
        ),
        { bitsAllocated: 16 }
      )) as Palette;

      expect(palette.tables).toEqual(
        tables(...sameInEachChannel([0x1000, 0x2000]))
      );
    }
  );

  it('keeps the negative first mapped value of an SS descriptor', async () => {
    const extra = [0, 1, 2].flatMap((channel) => [
      { tag: 0x00281101 + channel, vr: 'SS', value: [4, -2, 8] },
      { tag: PALETTE_DATA + channel, vr: 'OW', value: Uint8Array.of(1, 2) },
    ]);

    expect(await readFrom(extra)).toMatchObject({ firstMapped: -2 });
  });

  it.each([
    ['no tables', [], /Palette Color Lookup Table Data is missing/],
    [
      'only two of its tables',
      paletteElements([4, 0, 8], [new Uint8Array(4), new Uint8Array(4)]),
      /Palette Color Lookup Table Data is missing/,
    ],
  ])('reports a palette with %s as missing', async (_name, extra, missing) => {
    expect(await readFrom(extra)).toEqual({
      missing: expect.stringMatching(missing),
    });
  });
});

/** Plain tables with no descriptor. */
const undescribed = (channels: readonly Uint8Array[]): DataElement[] =>
  channels.map((table, channel) => ({
    tag: PALETTE_DATA + channel,
    vr: 'OW',
    value: table,
  }));

describe('readPalette of an incomplete descriptor', () => {
  it.each([
    [
      'with no descriptor as 16 bit entries from stored value 0',
      undescribed(sameInEachChannel([0x1234, 0xabcd]).map((c) => wordBytes(c))),
      {
        firstMapped: 0,
        bits: 8,
        tables: tables(...sameInEachChannel([0x12, 0xab])),
      },
    ],
    [
      'with no descriptor, keeping 8 bit entries held in words',
      undescribed(sameInEachChannel([0xab, 0xcd]).map((c) => wordBytes(c))),
      {
        firstMapped: 0,
        bits: 8,
        tables: tables(...sameInEachChannel([0xab, 0xcd])),
      },
    ],
    [
      'of two values as 8 bit entries where its count takes a byte each',
      paletteElements(
        [4, 3],
        sameInEachChannel([1, 2, 3, 4]).map((c) => Uint8Array.from(c))
      ),
      {
        firstMapped: 3,
        bits: 8,
        tables: tables(...sameInEachChannel([1, 2, 3, 4])),
      },
    ],
    [
      'of one value, cutting each table at its count',
      paletteElements(
        [2],
        sameInEachChannel([0x1000, 0x2000, 0x3000]).map((c) => wordBytes(c))
      ),
      {
        firstMapped: 0,
        bits: 8,
        tables: tables(...sameInEachChannel([0x10, 0x20])),
      },
    ],
    [
      'with no descriptor, counting the entries a segmented table expands to',
      undescribed([]).concat(
        sameInEachChannel([0, 3, 0x1000, 0x2000, 0x3000]).map((c, channel) => ({
          tag: SEGMENTED_PALETTE_DATA + channel,
          vr: 'OW',
          value: wordBytes(c),
        }))
      ),
      {
        firstMapped: 0,
        bits: 8,
        tables: tables(...sameInEachChannel([0x10, 0x20, 0x30])),
      },
    ],
  ])('reads a palette %s', async (_name, extra, palette) => {
    expect(await readFrom(extra)).toEqual(palette);
  });

  it('cuts the green and blue tables at the count the red one holds', async () => {
    const palette = (await readFrom(
      undescribed([
        Uint8Array.of(1, 2),
        Uint8Array.of(1, 2, 3, 4),
        Uint8Array.of(5, 6, 7, 8, 9, 10),
      ])
    )) as Palette;

    expect(palette.tables.map((table) => table.length)).toEqual([1, 1, 1]);
  });
});

describe('paletteWarnings', () => {
  const warningsFrom = async (
    extra: DataElement[],
    options: NativePixelOptions = {}
  ) => paletteWarnings(await paletteDataset(extra, options), true);

  it('says nothing of tables that hold the count their descriptor declares', async () => {
    expect(
      await warningsFrom(
        paletteElements(
          [3, 0, 8],
          sameInEachChannel([1, 2, 3]).map((c) => Uint8Array.from([...c, 0]))
        )
      )
    ).toEqual([]);
  });

  it('names what a descriptor lacks and what stood in for it', async () => {
    expect(
      await warningsFrom(
        undescribed(sameInEachChannel([1, 2, 3]).map((c) => wordBytes(c)))
      )
    ).toEqual([
      [
        'Incomplete lookup table descriptor',
        'The Red Palette Color LUT Descriptor lacks a usable entry count, ' +
          'first mapped value and bit depth. Colors were looked up assuming ' +
          '3 entries (the length of the table), a first mapped value of 0 ' +
          'and 16 bit entries (as the table holds them).',
      ],
    ]);
  });

  it('names the bits a descriptor of two values takes from its table', async () => {
    expect(
      await warningsFrom(
        paletteElements(
          [4, 0],
          sameInEachChannel([1, 2, 3, 4]).map((c) => Uint8Array.from(c))
        )
      )
    ).toEqual([
      [
        'Incomplete lookup table descriptor',
        'The Red Palette Color LUT Descriptor lacks a usable bit depth. ' +
          'Colors were looked up assuming 8 bit entries (as the table holds them).',
      ],
    ]);
  });

  it('names tables that hold more or fewer entries than the red descriptor declares', async () => {
    const long = wordBytes([1, 2, 3, 4, 5]);
    expect(
      await warningsFrom(
        paletteElements([4, 0, 16], [long, long, Uint8Array.of(1, 2)]),
        { bitsAllocated: 16 }
      )
    ).toEqual([
      [
        'Lookup table length mismatch',
        'The Red and Green Palette Color LUTs each hold 5 entries where the ' +
          'Red Palette Color LUT Descriptor declares 4. Entries after the ' +
          'first 4 were ignored.',
      ],
      [
        'Lookup table length mismatch',
        'The Blue Palette Color LUT holds 1 entry where the Red Palette ' +
          'Color LUT Descriptor declares 4. Stored values past the last ' +
          'entry were given the last entry.',
      ],
    ]);
  });

  it('counts the words a 16 bit table a few entries short holds', async () => {
    const short = wordBytes(Array.from({ length: 255 }, (_, index) => index));
    expect(
      await warningsFrom(paletteElements([256, 0, 16], [short, short, short]), {
        bitsAllocated: 16,
      })
    ).toEqual([
      [
        'Lookup table length mismatch',
        'The Red, Green and Blue Palette Color LUTs each hold 255 entries ' +
          'where the Red Palette Color LUT Descriptor declares 256. Stored ' +
          'values past the last entry were given the last entry.',
      ],
    ]);
  });

  it.each([
    [
      'a segmented table that cannot expand',
      paletteElements(
        [2, 0, 16],
        sameInEachChannel([1, 2, 40]).map((c) => wordBytes(c)),
        SEGMENTED_PALETTE_DATA
      ),
    ],
    ['a palette with no tables', []],
  ])('leaves %s to its decode', async (_name, extra) => {
    expect(await warningsFrom(extra)).toEqual([]);
  });
});
