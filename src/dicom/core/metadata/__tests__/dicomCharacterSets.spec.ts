import { describe, expect, it, vi } from 'vitest';
import { getDatasetTag } from '../datasetAccess';
import { characterSetDecoder } from '../dicomCharacterSet';
import { readDicomDataset } from '../readDataset';
import { Tags } from '../dicomTags';
import {
  buildSlice,
  CHINESE_NAME_BYTES,
  CHINESE_NAME,
  GB18030_NAME_BYTES,
  GB18030_NAME,
  JAPANESE_NAME,
  JAPANESE_NAME_BYTES,
  KATAKANA_NAME,
  KATAKANA_NAME_BYTES,
  KOREAN_NAME,
  KOREAN_NAME_BYTES,
  LATIN1_NAME_BYTES,
  LATIN1_NAME,
  MIXED_JIS_NAME,
  MIXED_JIS_NAME_BYTES,
  utf8,
} from '@/tests/specs/dicomElementFixtures';
import { rawElement } from '@/tests/specs/syntheticDicom';

const CURRENT_PATIENT_LOCATION = '00380300';
const STUDY_COMMENTS = '00324000';
const JIS = 'ISO 2022 IR 13\\ISO 2022 IR 87';
const GREEK_EXTENSION = 'ISO 2022 IR 100\\ISO 2022 IR 126';

const ascii = (text: string) => Array.from(text, (char) => char.charCodeAt(0));
const LATIN9_NAME = 'M\u00fcller^\u20ac';
const LATIN9_NAME_BYTES = Uint8Array.of(
  ...ascii('M'),
  0xfc,
  ...ascii('ller^'),
  0xa4
);
/** `ESC - b` designates ISO-IR 203 Latin-9 to G1 before each high byte. */
const LATIN9_EXTENSION_NAME_BYTES = Uint8Array.of(
  ...ascii('M\x1b-b'),
  0xfc,
  ...ascii('ller^\x1b-b'),
  0xa4
);
/** `ESC - F` designates ISO-IR 126 Greek to G1, then the high bytes follow. */
const greek = (...bytes: number[]) =>
  Uint8Array.of(...ascii('\x1b-F'), ...bytes);

const read = (...options: Parameters<typeof buildSlice>) => {
  const dataset = readDicomDataset(buildSlice(...options));
  return (tag: string) => getDatasetTag(dataset, tag);
};

// (0038,0300) is LO, whose value multiplicity is 1-n.
const patientLocation = (value: Uint8Array) =>
  rawElement(0x0038, 0x0300, 'LO', value);

describe('DICOM text in a declared character set', () => {
  it.each([
    ['ISO 2022 IR 6\\ISO 2022 IR 87', JAPANESE_NAME_BYTES, JAPANESE_NAME],
    ['ISO 2022 IR 6\\ISO 2022 IR 149', KOREAN_NAME_BYTES, KOREAN_NAME],
    ['ISO 2022 IR 6\\ISO 2022 IR 58', CHINESE_NAME_BYTES, CHINESE_NAME],
    ['GB18030', GB18030_NAME_BYTES, GB18030_NAME],
    ['ISO_IR 100', LATIN1_NAME_BYTES, LATIN1_NAME],
    ['ISO_IR 203', LATIN9_NAME_BYTES, LATIN9_NAME],
    [
      'ISO 2022 IR 6\\ISO 2022 IR 203',
      LATIN9_EXTENSION_NAME_BYTES,
      LATIN9_NAME,
    ],
    [JIS, KATAKANA_NAME_BYTES, KATAKANA_NAME],
    [JIS, MIXED_JIS_NAME_BYTES, MIXED_JIS_NAME],
  ])(
    'decodes a patient name written in %s',
    (specificCharacterSet, patientNameBytes, name) => {
      expect(
        read({ specificCharacterSet, patientNameBytes })(Tags.PatientName)
      ).toBe(name);
    }
  );

  it('tries a character set declared many times only once per value', () => {
    const decoder = characterSetDecoder(Array(1000).fill('ISO_IR 192'));
    const decode = vi.spyOn(TextDecoder.prototype, 'decode');

    try {
      expect(decoder.values('A\xff', 'PN')).toEqual(['A\ufffd']);
      // One strict UTF-8 attempt, then the lenient fallback.
      expect(decode).toHaveBeenCalledTimes(2);
    } finally {
      decode.mockRestore();
    }
  });

  it('decodes a name whose character set is padded with a null', () => {
    expect(
      read({
        specificCharacterSet: 'GB18030\0',
        patientNameBytes: GB18030_NAME_BYTES,
      })(Tags.PatientName)
    ).toBe(GB18030_NAME);
  });

  it('reads a name whose character set is an unknown term named like an object member', () => {
    expect(
      read({
        specificCharacterSet: 'CONSTRUCTOR',
        patientNameBytes: Uint8Array.from(ascii('Doe^Jane')),
      })(Tags.PatientName)
    ).toBe('Doe^Jane');
  });

  // A backslash inside an LT is a character, not a value delimiter.
  it('renders 0x5c as a yen sign inside an LT when JIS X 0201 is declared', () => {
    const tag = read({
      specificCharacterSet: JIS,
      extraElements: [rawElement(0x0032, 0x4000, 'LT', utf8('C:\\DICOM'))],
    });

    expect(tag(STUDY_COMMENTS)).toBe('C:\u00a5DICOM');
  });

  it('keeps a numeric VR out of the character set conversion', () => {
    const tag = read({
      specificCharacterSet: JIS,
      patientNameBytes: MIXED_JIS_NAME_BYTES,
      imageOrientationPatient: [1, 0, 0, 0, -1, 0],
      imagePositionPatient: [1.5, -2, 3],
      pixelSpacing: [0.5, 0.75],
    });

    expect(tag(Tags.PatientName)).toBe(MIXED_JIS_NAME);
    expect(tag(Tags.ImageOrientationPatient)).toBe('1\\0\\0\\0\\-1\\0');
    expect(tag(Tags.ImagePositionPatient)).toBe('1.5\\-2\\3');
    expect(tag(Tags.PixelSpacing)).toBe('0.5\\0.75');
  });

  it('decodes each value of a multi valued LO on its own', () => {
    const latin1 = read({
      specificCharacterSet: 'ISO_IR 100',
      extraElements: [
        patientLocation(
          Uint8Array.of(
            ...[0x42, 0xe4, 0x63, 0x6b, 0x65, 0x72, 0x5c],
            ...[0x4a, 0xf6, 0x72, 0x67, 0x20]
          )
        ),
      ],
    });
    const unicode = read({
      specificCharacterSet: 'ISO_IR 192',
      extraElements: [patientLocation(utf8('\u738b\\\u5c0f\u660e'))],
    });

    expect(latin1(CURRENT_PATIENT_LOCATION)).toBe('B\u00e4cker\\J\u00f6rg');
    expect(unicode(CURRENT_PATIENT_LOCATION)).toBe('\u738b\\\u5c0f\u660e');
  });

  // Value 1 returns at '=' and '^' only in a PN, and at a backslash only where
  // it separates values.
  it.each([
    [
      'an LO across = and ^',
      {
        extraElements: [
          patientLocation(greek(0xc1, 0xc2, 0x3d, 0xc3, 0x5e, 0xc4, 0xc5)),
        ],
      },
      CURRENT_PATIENT_LOCATION,
      '\u0391\u0392=\u0393^\u0394\u0395',
    ],
    [
      'an LT across a backslash',
      {
        extraElements: [
          rawElement(0x0032, 0x4000, 'LT', greek(0xc1, 0x5c, 0xc3)),
        ],
      },
      STUDY_COMMENTS,
      '\u0391\\\u0393',
    ],
    [
      'an LO up to a value delimiter',
      { extraElements: [patientLocation(greek(0xc1, 0x5c, 0xc3))] },
      CURRENT_PATIENT_LOCATION,
      '\u0391\\\u00c3',
    ],
    [
      'a PN up to a component delimiter',
      { patientNameBytes: greek(0xc1, 0x5e, 0xc3) },
      Tags.PatientName,
      '\u0391^\u00c3',
    ],
  ])('keeps a G1 extension in %s', (_, options, tag, text) => {
    expect(
      read({ specificCharacterSet: GREEK_EXTENSION, ...options })(tag)
    ).toBe(text);
  });
});
