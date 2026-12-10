import { describe, expect, it } from 'vitest';
import {
  EXPLICIT_VR_BIG_ENDIAN,
  EXPLICIT_VR_LITTLE_ENDIAN,
  IMPLICIT_VR_LITTLE_ENDIAN,
  LAYOUT_HEAD_LENGTH,
  PART_10_HEADER_LENGTH,
  dataSetSyntax,
  itemIsExplicitVr,
  sniffDicomLayout,
} from '../dicomLayout';
import { concatBytes } from '../../utils';
import {
  stripFileMeta,
  stripPreamble,
  toImplicitVr,
} from '@/tests/specs/syntheticDicom';
import { buildSlice } from '@/tests/specs/dicomElementFixtures';

const head = (bytes: Uint8Array) => bytes.subarray(0, LAYOUT_HEAD_LENGTH);
const withPrefix = (bytes: Uint8Array) =>
  concatBytes([buildSlice().subarray(0, PART_10_HEADER_LENGTH), bytes]);

describe('sniffDicomLayout', () => {
  it('reads a Part 10 file as preamble and file meta information', () => {
    expect(sniffDicomLayout(head(buildSlice()))).toEqual({
      preamble: true,
      fileMeta: true,
    });
  });

  it.each([false, true])(
    'reads file meta information at the first byte when the preamble is missing (implicit: %s)',
    (implicitVr) => {
      const file = stripPreamble(buildSlice());
      const opening = implicitVr ? toImplicitVr(file) : file;
      expect(sniffDicomLayout(head(opening))).toEqual({
        preamble: false,
        fileMeta: true,
      });
    }
  );

  it.each([false, true])(
    'reads a bare data set as having no file meta information (implicit: %s)',
    (implicitVr) => {
      expect(
        sniffDicomLayout(head(stripFileMeta(buildSlice({ implicitVr }))))
      ).toEqual({ preamble: false, fileMeta: false });
    }
  );

  it.each([
    ['an explicit VR data set', stripFileMeta(buildSlice()), false],
    [
      'file meta written in implicit VR',
      toImplicitVr(stripPreamble(buildSlice())),
      true,
    ],
  ])(
    'reads a DICM prefix followed by %s (file meta: %s)',
    (_, rest, fileMeta) => {
      expect(sniffDicomLayout(head(withPrefix(rest)))).toEqual({
        preamble: true,
        fileMeta,
      });
    }
  );

  it('judges a first element from fewer bytes than a preamble takes', () => {
    expect(
      sniffDicomLayout(stripFileMeta(buildSlice()).subarray(0, 8))
    ).toMatchObject({ fileMeta: false });
  });

  it('reads a bare implicit VR data set that opens with a private group ahead of group 0008', () => {
    const opening = new Uint8Array([
      0x03, 0x00, 0x10, 0x00, 0x10, 0x00, 0x00, 0x00,
    ]);
    expect(sniffDicomLayout(opening)).toEqual({
      preamble: false,
      fileMeta: false,
    });
    expect(dataSetSyntax(undefined, opening)).toBe(IMPLICIT_VR_LITTLE_ENDIAN);
  });

  it.each([
    ['all zeros', new Uint8Array(512)],
    [
      'a first element outside the opening groups',
      new Uint8Array([0x10, 0x00, 0x10, 0x00, 0x50, 0x4e, 0, 0]),
    ],
    ['letters all the way down', new Uint8Array(256).fill(0x41)],
    ['too few bytes for an element', new Uint8Array([0x08, 0x00, 0x16])],
  ])('rejects %s', (_case, bytes) => {
    expect(() => sniffDicomLayout(bytes)).toThrow(/Not DICOM/);
  });

  it('rejects a DICM prefix followed by noise', () => {
    expect(() =>
      sniffDicomLayout(withPrefix(new Uint8Array(64).fill(0x41)))
    ).toThrow(/Not DICOM/);
  });
});

describe('dataSetSyntax', () => {
  const openings = {
    explicit: stripFileMeta(buildSlice()),
    implicit: stripFileMeta(buildSlice({ implicitVr: true })),
  };

  it.each([
    {
      named: undefined,
      first: 'explicit',
      expected: EXPLICIT_VR_LITTLE_ENDIAN,
    },
    {
      named: undefined,
      first: 'implicit',
      expected: IMPLICIT_VR_LITTLE_ENDIAN,
    },
    {
      named: EXPLICIT_VR_LITTLE_ENDIAN,
      first: 'explicit',
      expected: EXPLICIT_VR_LITTLE_ENDIAN,
    },
    {
      named: EXPLICIT_VR_LITTLE_ENDIAN,
      first: 'implicit',
      expected: IMPLICIT_VR_LITTLE_ENDIAN,
    },
    {
      named: IMPLICIT_VR_LITTLE_ENDIAN,
      first: 'explicit',
      expected: EXPLICIT_VR_LITTLE_ENDIAN,
    },
    {
      named: EXPLICIT_VR_BIG_ENDIAN,
      first: 'implicit',
      expected: EXPLICIT_VR_BIG_ENDIAN,
    },
    {
      named: '1.2.840.10008.1.2.4.50',
      first: 'implicit',
      expected: '1.2.840.10008.1.2.4.50',
    },
  ] as const)(
    'reads a data set named $named whose first element is $first VR as $expected',
    ({ named, first, expected }) => {
      expect(dataSetSyntax(named, openings[first])).toBe(expected);
    }
  );
});

describe('itemIsExplicitVr', () => {
  // A tag, then either a VR or the low bytes of a 32 bit length.
  const opening = (b4: number, b5: number) =>
    new Uint8Array([0x40, 0x00, 0x60, 0xa1, b4, b5, 0, 0]);
  const LO = [0x4c, 0x4f] as const;

  it.each([
    ['an explicit VR sequence', true, LO, true],
    ['an implicit VR sequence', false, LO, false],
    [
      'an explicit VR sequence, with a short implicit length',
      true,
      [8, 0],
      false,
    ],
    [
      'an explicit VR sequence, with letters that name no VR',
      true,
      [0x5a, 0x5a],
      true,
    ],
    [
      'an explicit VR sequence, with lower case letters',
      true,
      [0x6c, 0x6f],
      false,
    ],
  ] as const)(
    'judges an item of %s',
    (_case, sequenceExplicitVr, [b4, b5], expected) => {
      expect(itemIsExplicitVr(sequenceExplicitVr, opening(b4, b5))).toBe(
        expected
      );
    }
  );
});
