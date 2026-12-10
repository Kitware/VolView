import { describe, expect, it } from 'vitest';
import { datasetFromTags } from '@/tests/dicomDataset';
import type { DicomElement } from '../dicomDataset';
import {
  inferredDescriptorWarnings,
  lengthWarnings,
  lutDataBits,
  readLutDescriptor,
  readLutTable,
} from '../lutData';
import { wordBytes } from '../../pixels/__tests__/pixelFixture';

const DESCRIPTOR = '00283002';

const descriptorOf = (value: string) =>
  readLutDescriptor(datasetFromTags([[DESCRIPTOR, value]]), DESCRIPTOR);

const element = (values: DicomElement['values']): DicomElement => ({
  tag: '00283006',
  group: 0x0028,
  element: 0x3006,
  vr: values.kind === 'number' ? 'US' : 'OW',
  values,
});

const bytesElement = (bytes: Uint8Array) =>
  element({ kind: 'bytes', values: [bytes] });

describe('readLutDescriptor', () => {
  it.each([
    ['its three values', '4\\10\\16', { entries: 4, first: 10, bits: 16 }],
    ['0 entries as 65536', '0\\0\\8', { entries: 65536, first: 0, bits: 8 }],
    [
      'an SS entry count as unsigned and keeps an SS first value',
      '-25536\\-1\\16',
      { entries: 40000, first: -1, bits: 16 },
    ],
  ])('reads %s', (_name, value, descriptor) => {
    expect(descriptorOf(value)).toEqual(descriptor);
  });

  const NOTHING = { entries: undefined, first: undefined, bits: undefined };

  it('reads nothing from a missing descriptor', () => {
    expect(readLutDescriptor(datasetFromTags([]), DESCRIPTOR)).toEqual(NOTHING);
    expect(readLutDescriptor(undefined, DESCRIPTOR)).toEqual(NOTHING);
  });

  it.each([
    [
      'a missing bit depth',
      '4\\10',
      { entries: 4, first: 10, bits: undefined },
    ],
    [
      'a blank first value',
      '4\\\\16',
      { entries: 4, first: undefined, bits: 16 },
    ],
    [
      'a first value that is no number',
      '4\\x\\16',
      { entries: 4, first: undefined, bits: 16 },
    ],
    ['an empty value', '', NOTHING],
  ])('reads the rest around %s', (_name, value, descriptor) => {
    expect(descriptorOf(value)).toEqual(descriptor);
  });
});

describe('readLutTable', () => {
  it.each([
    [
      'OW words, dropping those past the declared entries',
      bytesElement(wordBytes([1000, 2000, 3000, 4000])),
      [1000, 2000, 3000],
      true,
      4,
    ],
    [
      'US values, dropping those past the declared entries',
      element({ kind: 'number', values: [1000, 2000, 3000, 4000] }),
      [1000, 2000, 3000],
      true,
      4,
    ],
    [
      'one byte an entry, without its pad byte',
      bytesElement(Uint8Array.of(10, 20, 30, 0)),
      [10, 20, 30],
      false,
      3,
    ],
    [
      '8 bit entries packed one to a word as words',
      bytesElement(wordBytes([0xab, 0xcd, 0xef])),
      [0xab, 0xcd, 0xef],
      true,
      3,
    ],
  ])('reads %s', (_name, data, values, wide, held) => {
    expect(readLutTable(data, { entries: 3 }, true)).toEqual({
      values: Uint16Array.from(values),
      wide,
      held,
    });
  });

  it('keeps what a short table holds', () => {
    expect(
      readLutTable(
        bytesElement(Uint8Array.of(10, 20)),
        { entries: 4, bits: 8 },
        true
      )
    ).toEqual({ values: Uint16Array.of(10, 20), wide: false, held: 2 });
    expect(
      readLutTable(bytesElement(Uint8Array.of(10, 20)), { entries: 4 }, true)
    ).toEqual({ values: Uint16Array.of(0x140a), wide: true, held: 1 });
    expect(
      readLutTable(
        element({ kind: 'number', values: [7] }),
        { entries: 4 },
        true
      )
    ).toEqual({ values: Uint16Array.of(7), wide: true, held: 1 });
  });

  it('counts the bytes of a table of byte entries held past its count', () => {
    expect(
      readLutTable(
        bytesElement(new Uint8Array(6)),
        { entries: 4, bits: 8 },
        true
      )
    ).toMatchObject({ wide: false, held: 6 });
  });

  it.each([{}, { bits: 16 }])(
    'reads a table of words a few entries short as the words it holds, declaring %o',
    (declared) => {
      const words = Array.from({ length: 255 }, (_, index) => index * 257);
      expect(
        readLutTable(
          bytesElement(wordBytes(words)),
          { entries: 256, ...declared },
          true
        )
      ).toEqual({ values: Uint16Array.from(words), wide: true, held: 255 });
    }
  );

  it.each([
    ['exactly a byte an entry', 4, 4, 4],
    ['a byte an entry and the pad byte of an odd count', 4, 3, 3],
  ])(
    'reads %s as bytes without a bit depth',
    (_name, length, entries, held) => {
      expect(
        readLutTable(bytesElement(new Uint8Array(length)), { entries }, true)
      ).toMatchObject({ wide: false, held });
    }
  );

  it.each([
    ['a word an entry without a bit depth', {}, [0x0201, 0x0403], true],
    ['a word an entry at 16 bits', { bits: 16 }, [0x0201, 0x0403], true],
    ['a byte an entry at 8 bits', { bits: 8 }, [1, 2, 3, 4], false],
  ])(
    'reads every entry of OW data without a count, %s',
    (_name, declared, values, wide) => {
      expect(
        readLutTable(bytesElement(Uint8Array.of(1, 2, 3, 4)), declared, true)
      ).toEqual({
        values: Uint16Array.from(values),
        wide,
        held: values.length,
      });
    }
  );

  it('reads every US value without a count', () => {
    expect(
      readLutTable(element({ kind: 'number', values: [7, 8, 9] }), {}, true)
    ).toEqual({ values: Uint16Array.of(7, 8, 9), wide: true, held: 3 });
  });

  it('reads big endian words, and the bytes they pair swapped', () => {
    expect(
      readLutTable(
        bytesElement(wordBytes([0x1234, 0x5678], false)),
        { entries: 2 },
        false
      )
    ).toEqual({ values: Uint16Array.of(0x1234, 0x5678), wide: true, held: 2 });
    expect(
      readLutTable(
        bytesElement(Uint8Array.of(20, 10, 0, 30)),
        { entries: 3 },
        false
      )
    ).toEqual({ values: Uint16Array.of(10, 20, 30), wide: false, held: 3 });
  });

  it('reads nothing from a missing or unread element', () => {
    expect(readLutTable(undefined, { entries: 3 }, true)).toBeUndefined();
    expect(
      readLutTable(
        element({ kind: 'omitted', byteLength: 6 }),
        { entries: 3 },
        true
      )
    ).toBeUndefined();
  });
});

describe('lutDataBits', () => {
  it.each([
    ['OW data a byte an entry', bytesElement(new Uint8Array(4)), 4, 8],
    ['OW data a word an entry', bytesElement(new Uint8Array(8)), 4, 16],
    ['OW data a few words short', bytesElement(new Uint8Array(510)), 256, 16],
    ['OW data a byte an entry, padded', bytesElement(new Uint8Array(4)), 3, 8],
    ['OW data without a count', bytesElement(new Uint8Array(4)), undefined, 16],
    ['US values', element({ kind: 'number', values: [1] }), 4, 16],
    ['no data, as segmented data reads', undefined, 4, 16],
  ])('gives %s the bits readLutTable reads', (_name, data, entries, bits) => {
    expect(lutDataBits(data, entries)).toBe(bits);
    if (data)
      expect(readLutTable(data, { entries }, true)?.wide).toBe(bits === 16);
  });
});

describe('inferredDescriptorWarnings', () => {
  const used = { entries: 256, first: 0, bits: 16 };

  it('says nothing of a whole descriptor', () => {
    expect(
      inferredDescriptorWarnings('Modality LUT', used, used, 'Done')
    ).toEqual([]);
  });

  it('names each value a descriptor lacks and what stood in for it', () => {
    expect(
      inferredDescriptorWarnings(
        'Red Palette Color LUT',
        {},
        used,
        'Colors were looked up'
      )
    ).toEqual([
      [
        'Incomplete lookup table descriptor',
        'The Red Palette Color LUT Descriptor lacks a usable entry count, ' +
          'first mapped value and bit depth. Colors were looked up assuming ' +
          '256 entries (the length of the table), a first mapped value of 0 ' +
          'and 16 bit entries (as the table holds them).',
      ],
    ]);
  });
});

describe('lengthWarnings', () => {
  it('says nothing of a table that holds its count', () => {
    expect(
      lengthWarnings(
        { names: ['Modality'], noun: 'LUT' },
        4,
        4,
        'its descriptor'
      )
    ).toEqual([]);
  });

  it.each([
    [
      'a long table',
      ['Modality'],
      300,
      'The Modality LUT holds 300 entries where its descriptor declares 256. ' +
        'Entries after the first 256 were ignored.',
    ],
    [
      'short tables',
      ['Red', 'Green', 'Blue'],
      200,
      'The Red, Green and Blue LUTs each hold 200 entries where its ' +
        'descriptor declares 256. Stored values past the last entry were ' +
        'given the last entry.',
    ],
  ])('describes %s', (_name, names, held, details) => {
    expect(
      lengthWarnings({ names, noun: 'LUT' }, held, 256, 'its descriptor')
    ).toEqual([['Lookup table length mismatch', details]]);
  });
});
