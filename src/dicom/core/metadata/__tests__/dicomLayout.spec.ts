import { describe, expect, it } from 'vitest';
import {
  EXPLICIT_VR_BIG_ENDIAN,
  EXPLICIT_VR_LITTLE_ENDIAN,
  IMPLICIT_VR_LITTLE_ENDIAN,
  LAYOUT_HEAD_LENGTH,
  dataSetSyntax,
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
  concatBytes([buildSlice().subarray(0, 132), bytes]);

describe('sniffDicomLayout', () => {
  it('reads a Part 10 file as preamble and file meta information', () => {
    expect(sniffDicomLayout(head(buildSlice()))).toEqual({
      preamble: true,
      fileMeta: true,
    });
  });

  it('reads file meta information at the first byte when the preamble is missing', () => {
    expect(sniffDicomLayout(head(stripPreamble(buildSlice())))).toEqual({
      preamble: false,
      fileMeta: true,
    });
  });

  it.each([false, true])(
    'reads a bare data set as having no file meta information (implicit: %s)',
    (implicitVr) => {
      expect(
        sniffDicomLayout(head(stripFileMeta(buildSlice({ implicitVr }))))
      ).toEqual({ preamble: false, fileMeta: false });
    }
  );

  it.each([
    ['an explicit VR data set', stripFileMeta(buildSlice())],
    [
      'file meta written in implicit VR',
      toImplicitVr(stripPreamble(buildSlice())),
    ],
  ])('reads a DICM prefix followed by %s as having no file meta', (_, rest) => {
    expect(sniffDicomLayout(head(withPrefix(rest)))).toEqual({
      preamble: true,
      fileMeta: false,
    });
  });

  it('judges a first element from fewer bytes than a preamble takes', () => {
    expect(
      sniffDicomLayout(stripFileMeta(buildSlice()).subarray(0, 8))
    ).toMatchObject({ fileMeta: false });
  });

  it.each([
    [
      'file meta written in implicit VR',
      [0x02, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00],
    ],
    [
      'a private group ahead of group 0008',
      [0x03, 0x00, 0x10, 0x00, 0x10, 0x00, 0x00, 0x00],
    ],
  ])('reads a bare implicit VR data set that opens with %s', (_case, bytes) => {
    const opening = new Uint8Array(bytes);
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
