import { describe, expect, it } from 'vitest';
import {
  modalityLutBits,
  modalityLutWarnings,
  readModalityLut,
} from '../modalityLut';
import {
  modalityLutElement,
  pixelInstance,
  wordBytes,
} from '../../pixels/__tests__/pixelFixture';
import { IMPLICIT_LE, type NativePixelOptions } from '@/tests/nativePixelDicom';

const DATA = wordBytes([1000, 2000, 3000]);

const datasetWith = async (
  descriptor: number[] | undefined,
  options: NativePixelOptions = {},
  data: Uint8Array | readonly number[] | null = DATA
) => {
  const { instance } = await pixelInstance({
    ...options,
    extra: [modalityLutElement(descriptor, data ?? undefined)],
  });
  return instance.dataset;
};

const XA = { sopClassUid: '1.2.840.10008.5.1.4.1.1.12.1' };

describe('modalityLutBits', () => {
  it.each([
    ['the descriptor third value', [3, 10, 16], {}, 16],
    ['fewer bits than the entries could hold', [3, 10, 12], {}, 12],
    // DCMTK reads the bits of a table whose descriptor gives too many or none.
    ['the table words for a width of zero', [3, 10, 0], {}, 16],
    ['the table words for a width past 16', [3, 10, 17], {}, 16],
    ['the table words for a descriptor of two values', [3, 10], {}, 16],
    ['nothing for an item with no LUT Descriptor', undefined, {}, undefined],
    ['nothing for a descriptor of one value', [3], {}, undefined],
    ['nothing for X-Ray Angiographic', [3, 10, 16], XA, undefined],
  ])('gives %s', async (_name, descriptor, options, bits) => {
    expect(modalityLutBits(await datasetWith(descriptor, options))).toBe(bits);
  });
});

describe('readModalityLut', () => {
  it.each([
    ['Explicit VR', {}, 10, 10],
    ['Implicit VR', { transferSyntaxUid: IMPLICIT_LE }, 10, 10],
    [
      'Implicit VR with signed pixels, whose first mapped value past 0x7fff is negative',
      { transferSyntaxUid: IMPLICIT_LE, pixelRepresentation: 1 },
      0xffff,
      -1,
    ],
    [
      'Explicit VR with signed pixels, likewise',
      { pixelRepresentation: 1 },
      0xffff,
      -1,
    ],
    [
      'unsigned pixels, whose first mapped value stays large',
      {},
      0xffff,
      0xffff,
    ],
  ])('reads the table of %s', async (_name, options, first, firstMapped) => {
    expect(
      readModalityLut(await datasetWith([3, first, 16], options), true)
    ).toEqual({
      firstMapped,
      bits: 16,
      values: Uint16Array.of(1000, 2000, 3000),
    });
  });

  // pydicom reads the count unsigned and the first mapped value as SS says.
  it.each([
    ['signed pixels', 1, -1000, -1000],
    ['unsigned pixels', 0, -1, -1],
  ])(
    'reads an SS descriptor of %s with entries past 0x7fff as unsigned counts',
    async (_name, pixelRepresentation, first, firstMapped) => {
      const entries = 40000;
      const table = Array.from({ length: entries }, (_, index) => index);
      const { instance } = await pixelInstance({
        pixelRepresentation,
        extra: [
          {
            tag: 0x00283000,
            vr: 'SQ',
            value: [
              [
                { tag: 0x00283002, vr: 'SS', value: [entries, first, 16] },
                { tag: 0x00283006, vr: 'OW', value: wordBytes(table) },
              ],
            ],
          },
        ],
      });

      const { values, ...lut } = readModalityLut(instance.dataset, true)!;

      expect(lut).toEqual({ firstMapped, bits: 16 });
      expect(values).toHaveLength(entries);
      expect(values.at(-1)).toBe(entries - 1);
    }
  );

  it.each([
    [
      'drops OW words past the declared entries',
      [2, 0, 16],
      wordBytes([1000, 2000, 3000]),
      [1000, 2000],
    ],
    [
      'drops US values past the declared entries',
      [2, 0, 16],
      [1000, 2000, 3000],
      [1000, 2000],
    ],
    [
      'reads an 8 bit table packed one entry to a word',
      [3, 0, 8],
      wordBytes([10, 20, 30]),
      [10, 20, 30],
    ],
    [
      'reads an 8 bit table one entry to a byte',
      [3, 0, 8],
      Uint8Array.of(10, 20, 30, 0),
      [10, 20, 30],
    ],
    ['keeps what a short table holds', [4, 0, 16], [1000, 2000], [1000, 2000]],
  ])('%s', async (_name, descriptor, data, values) => {
    const lut = readModalityLut(await datasetWith(descriptor, {}, data), true);

    expect(lut?.values).toEqual(Uint16Array.from(values));
  });

  it.each([
    ['no LUT Descriptor', undefined, DATA],
    ['a LUT Descriptor of one value', [3], DATA],
    ['no LUT Data', [3, 10, 16], null],
    ['empty OW LUT Data', [3, 10, 16], new Uint8Array(0)],
  ])('finds no table in an item with %s', async (_name, descriptor, data) => {
    const dataset = await datasetWith(descriptor, {}, data);

    expect(readModalityLut(dataset, true)).toBeUndefined();
    expect(modalityLutBits(dataset)).toBeUndefined();
  });
});

describe('modalityLutWarnings', () => {
  const warningsOf = async (
    descriptor: number[] | undefined,
    data: Uint8Array | readonly number[] = DATA,
    options: NativePixelOptions = {}
  ) => modalityLutWarnings(await datasetWith(descriptor, options, data), true);

  it.each([
    ['a whole descriptor its table matches', [3, 10, 16], DATA, {}],
    ['X-Ray Angiographic, which leaves its table unapplied', [3], DATA, XA],
  ])('says nothing of %s', async (_name, descriptor, data, options) => {
    expect(await warningsOf(descriptor, data, options)).toEqual([]);
  });

  it('says nothing of a data set without a Modality LUT', async () => {
    const { instance } = await pixelInstance();

    expect(modalityLutWarnings(instance.dataset, true)).toEqual([]);
  });

  it.each([
    [
      'no descriptor',
      undefined,
      'entry count, first mapped value and bit depth',
    ],
    ['a descriptor of one value', [3], 'first mapped value and bit depth'],
  ])(
    'leaves the table of %s unapplied, saying so',
    async (_name, descriptor, lacked) => {
      expect(await warningsOf(descriptor)).toEqual([
        [
          'Modality LUT not applied',
          `The Modality LUT Descriptor lacks a usable ${lacked}, so its ` +
            'table was not applied. Pixel values are the stored values, ' +
            'rescaled by Rescale Slope and Intercept where the file gives them.',
        ],
      ]);
    }
  );

  it.each([
    ['a descriptor of two values', [3, 10]],
    ['a width past 16', [3, 10, 17]],
  ])('names the bit depth read for %s', async (_name, descriptor) => {
    expect(await warningsOf(descriptor)).toEqual([
      [
        'Incomplete lookup table descriptor',
        'The Modality LUT Descriptor lacks a usable bit depth. Its table was ' +
          'applied assuming 16 bit entries (as the table holds them).',
      ],
    ]);
  });

  it.each([
    [
      'a long table',
      [2, 0, 16],
      DATA,
      'holds 3 entries where its descriptor declares 2. Entries after the first 2 were ignored.',
    ],
    [
      'a short table',
      [5, 0, 16],
      [1000, 2000, 3000],
      'holds 3 entries where its descriptor declares 5. Stored values past the last entry were given the last entry.',
    ],
  ])('names the length of %s', async (_name, descriptor, data, details) => {
    expect(await warningsOf(descriptor, data)).toEqual([
      ['Lookup table length mismatch', `The Modality LUT ${details}`],
    ]);
  });
});
