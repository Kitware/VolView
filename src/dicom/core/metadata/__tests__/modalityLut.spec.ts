import { describe, expect, it } from 'vitest';
import { modalityLutBits, readModalityLut } from '../modalityLut';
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
  data: Uint8Array | null = DATA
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
    ['nothing for a width of zero', [3, 10, 0], {}, undefined],
    ['nothing for a width past 16', [3, 10, 17], {}, undefined],
    ['nothing for an item with no LUT Descriptor', undefined, {}, undefined],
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

  it.each([
    ['signed pixels', 1, -1000, -1000],
    ['unsigned pixels', 0, -1, 0xffff],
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
    ['no LUT Descriptor', undefined, DATA],
    ['no LUT Data', [3, 10, 16], null],
    ['empty OW LUT Data', [3, 10, 16], new Uint8Array(0)],
  ])('finds no table in an item with %s', async (_name, descriptor, data) => {
    const dataset = await datasetWith(descriptor, {}, data);

    expect(readModalityLut(dataset, true)).toBeUndefined();
    expect(modalityLutBits(dataset)).toBeUndefined();
  });
});
