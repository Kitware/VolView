import { describe, expect, it } from 'vitest';
import {
  DicomDataset,
  findElement,
  sequenceItems,
  unreadElements,
} from '../dicomDataset';
import { readDicomDataset, readPublicDataset } from '../readDataset';
import { concatBytes } from '../../utils';
import {
  rawElement,
  sequence,
  undefinedLengthItem,
  undefinedLengthSequence,
} from '@/tests/specs/syntheticDicom';
import { datasetFromTags } from '@/tests/dicomDataset';
import { Tags } from '../dicomTags';
import {
  buildSlice,
  JAPANESE_NAME,
  JAPANESE_NAME_BYTES,
  MIXED_VR_ELEMENTS,
  UNREADABLE_PIXEL_MEASURES,
  UTF8_NAME,
  UTF8_NAME_BYTES,
  utf8,
} from '@/tests/specs/dicomElementFixtures';
import { readModalityLut } from '../modalityLut';
import { deeplyNested } from '../../header/__tests__/deepNesting';
import { readPalette } from '../../pixels/palette';
import {
  modalityLutElement,
  paletteElements,
  pixelInstance,
  wordBytes,
} from '../../pixels/__tests__/pixelFixture';

const SPECIFIC_CHARACTER_SET = '00080005';
const ICC_PROFILE = '00282000';
const FRAME_DIMENSION_POINTER = '0028000A';
const REQUEST_ATTRIBUTES = '00400275';
const REFERENCED_STUDY = '00400008';
const CODE_MEANING = '00080104';
const SCHEDULED_PROCEDURE_STEP_ID = '00400009';
const CURRENT_PATIENT_LOCATION = '00380300';
const PERFORMING_PHYSICIAN_NAME = '00081050';
const STUDY_COMMENTS = '00324000';

// (0040,0275) holding one item that itself holds a sequence, which is the
// shape an enhanced object's functional groups take.
const NESTED_SEQUENCE = sequence(0x0040, 0x0275, [
  concatBytes([
    sequence(0x0040, 0x0008, [
      rawElement(0x0008, 0x0104, 'LO', utf8('MEANING ')),
    ]),
    rawElement(0x0040, 0x0009, 'SH', utf8('SPS1    ')),
  ]),
]);

// A Japanese data set names the default repertoire and the extension its
// ideographic runs escape into, which is the shape real studies write.
const JAPANESE_CHARACTER_SET = 'ISO 2022 IR 6\\ISO 2022 IR 87';

// A code meaning whose UTF-8 bytes no single byte character set survives,
// padded to an even length.
const UTF8_ITEM_TEXT = '\u738b ';

const valuesOf = (dataset: DicomDataset, tag: string) =>
  findElement(dataset, tag)?.values;

describe('readDicomDataset', () => {
  it('keeps the tag, VR and value multiplicity of every element', () => {
    const dataset = readDicomDataset(
      buildSlice({ pixelSpacing: [0.5, 0.75], imagePositionPatient: [0, 0, 0] })
    );

    expect(findElement(dataset, Tags.PixelSpacing)).toMatchObject({
      tag: Tags.PixelSpacing,
      group: 0x0028,
      element: 0x0030,
      vr: 'DS',
    });
    expect(valuesOf(dataset, Tags.PixelSpacing)).toEqual({
      kind: 'text',
      values: ['0.5', '0.75'],
    });
    expect(valuesOf(dataset, Tags.ImagePositionPatient)).toEqual({
      kind: 'text',
      values: ['0', '0', '0'],
    });
  });

  it('reads a number element with no value as empty, not as zero', () => {
    const dataset = readDicomDataset(
      buildSlice({
        extraElements: [rawElement(0x0028, 0x0106, 'US', new Uint8Array())],
      })
    );

    expect(valuesOf(dataset, '00280106')).toMatchObject({ values: [] });
  });

  it('descends into a sequence and into the sequence inside it', () => {
    const dataset = readDicomDataset(
      buildSlice({ extraElements: [NESTED_SEQUENCE] })
    );
    const outer = sequenceItems(dataset, REQUEST_ATTRIBUTES);
    const inner = sequenceItems(outer[0], REFERENCED_STUDY);

    expect(outer).toHaveLength(1);
    expect(valuesOf(outer[0], SCHEDULED_PROCEDURE_STEP_ID)).toEqual({
      kind: 'text',
      values: ['SPS1'],
    });
    expect(inner).toHaveLength(1);
    expect(valuesOf(inner[0], CODE_MEANING)).toEqual({
      kind: 'text',
      values: ['MEANING'],
    });
  });

  it.each([
    ['inherits the enclosing', []],
    [
      'declares its own',
      [rawElement(0x0008, 0x0005, 'CS', utf8('ISO_IR 192'))],
    ],
  ])('decodes an item that %s character set once', (_, localCharacterSet) => {
    const dataset = readDicomDataset(
      buildSlice({
        specificCharacterSet: 'ISO_IR 192',
        extraElements: [
          sequence(0x0040, 0x0275, [
            concatBytes([
              ...localCharacterSet,
              rawElement(0x0008, 0x0104, 'LO', utf8(UTF8_ITEM_TEXT)),
            ]),
          ]),
        ],
      })
    );
    const [requested] = sequenceItems(dataset, REQUEST_ATTRIBUTES);

    expect(valuesOf(requested, CODE_MEANING)).toEqual({
      kind: 'text',
      values: ['\u738b'],
    });
  });

  it.each([
    [
      'a defined length',
      (content: Uint8Array) => sequence(0x0040, 0x0275, [content]),
    ],
    [
      'an undefined length',
      (content: Uint8Array) =>
        undefinedLengthSequence(0x0040, 0x0275, undefinedLengthItem(content)),
    ],
  ])(
    'decodes an item of %s sequence that declares a character set extension',
    (_, build) => {
      const dataset = readDicomDataset(
        buildSlice({
          specificCharacterSet: JAPANESE_CHARACTER_SET,
          extraElements: [
            build(
              concatBytes([
                rawElement(0x0008, 0x0005, 'CS', utf8(JAPANESE_CHARACTER_SET)),
                rawElement(0x0010, 0x0010, 'PN', JAPANESE_NAME_BYTES),
              ])
            ),
          ],
        })
      );
      const [requested] = sequenceItems(dataset, REQUEST_ATTRIBUTES);

      expect(requested.specificCharacterSet).toEqual([
        'ISO 2022 IR 6',
        'ISO 2022 IR 87',
      ]);
      expect(valuesOf(requested, Tags.PatientName)).toEqual({
        kind: 'text',
        values: [JAPANESE_NAME],
      });
    }
  );

  it.each([
    ['explicit', false],
    ['implicit', true],
  ])(
    'reads the elements of an %s VR ultrasound region item',
    (_, implicitVr) => {
      const dataset = readDicomDataset(
        buildSlice({
          implicitVr,
          ultrasoundRegion: { physicalDeltaX: 0.1, physicalDeltaY: 0.2 },
        })
      );
      const [region] = sequenceItems(dataset, Tags.SequenceOfUltrasoundRegions);

      expect(region.elements.map(({ tag }) => tag)).toEqual([
        '00186024',
        '00186026',
        '0018602C',
        '0018602E',
      ]);
      expect(valuesOf(region, Tags.PhysicalDeltaX)).toEqual({
        kind: 'number',
        values: [0.1],
      });
    }
  );

  it('says why it could not read the items of a sequence', () => {
    // An item that claims more bytes than the sequence holds.
    const truncatedItem = new Uint8Array([
      0xfe, 0xff, 0x00, 0xe0, 0x40, 0x00, 0x00, 0x00, 0x18, 0x00, 0x24, 0x60,
    ]);
    const dataset = readDicomDataset(
      buildSlice({
        extraElements: [rawElement(0x0018, 0x6011, 'SQ', truncatedItem)],
      })
    );
    const values = valuesOf(dataset, Tags.SequenceOfUltrasoundRegions);
    if (values?.kind !== 'unread') throw new Error('unexpectedly read');

    expect(values.reason.length).toBeGreaterThan(0);
  });

  it('measures a buffer VR no reader decodes and reads an AT as referenced tags', () => {
    const dataset = readDicomDataset(
      buildSlice({ extraElements: MIXED_VR_ELEMENTS })
    );

    expect(valuesOf(dataset, ICC_PROFILE)).toEqual({
      kind: 'omitted',
      byteLength: 8,
    });
    expect(valuesOf(dataset, FRAME_DIMENSION_POINTER)).toEqual({
      kind: 'attributeTag',
      values: [
        { group: 0x0018, element: 0x1063 },
        { group: 0x0028, element: 0x00ff },
      ],
    });
  });

  it('applies the declared character set to the VRs it reaches', () => {
    const dataset = readDicomDataset(
      buildSlice({
        specificCharacterSet: 'ISO_IR 192',
        patientNameBytes: UTF8_NAME_BYTES,
      })
    );

    expect(dataset.specificCharacterSet).toEqual(['ISO_IR 192']);
    expect(valuesOf(dataset, Tags.PatientName)).toEqual({
      kind: 'text',
      values: [UTF8_NAME],
    });
  });

  it.each([
    ['LO', 0x0038, 0x0300, CURRENT_PATIENT_LOCATION],
    ['PN', 0x0008, 0x1050, PERFORMING_PHYSICIAN_NAME],
  ])(
    'separates %s values on a delimiter, not on a multibyte character',
    (vr, group, element, tag) => {
      const dataset = readDicomDataset(
        buildSlice({
          specificCharacterSet: 'GB18030',
          extraElements: [
            rawElement(
              group,
              element,
              vr,
              new Uint8Array([0x81, 0x5c, 0x5c, 0x81, 0x40])
            ),
          ],
        })
      );

      expect(valuesOf(dataset, tag)).toEqual({
        kind: 'text',
        values: ['\u4e57', '\u4e02'],
      });
    }
  );

  it('keeps a backslash inside a single valued text VR as a character', () => {
    const dataset = readDicomDataset(
      buildSlice({
        extraElements: [rawElement(0x0032, 0x4000, 'LT', utf8('C:\\DICOM'))],
      })
    );

    expect(valuesOf(dataset, STUDY_COMMENTS)).toEqual({
      kind: 'text',
      values: ['C:\\DICOM'],
    });
  });

  it('reports a missing attribute as missing rather than as a default', () => {
    const dataset = readDicomDataset(buildSlice());

    expect(dataset.specificCharacterSet).toBeUndefined();
    expect(findElement(dataset, SPECIFIC_CHARACTER_SET)).toBeUndefined();
    expect(findElement(dataset, ICC_PROFILE)).toBeUndefined();
  });
});

// Padding is stripped as pydicom 3.0.2 does, by VR, except that a value
// inside a multi-valued element loses its padding too, and leading spaces go
// wherever PS3.5 Table 6.2-1 does not make them significant.
describe('padding', () => {
  const TEXT_VALUE = '0040A160';
  const textValues = (vr: string, bytes: Uint8Array, characterSet = '') =>
    valuesOf(
      readDicomDataset(
        concatBytes([
          ...(characterSet
            ? [rawElement(0x0008, 0x0005, 'CS', utf8(characterSet))]
            : []),
          // A bare data set opens with a group its sniffer knows.
          rawElement(0x0008, 0x0060, 'CS', utf8('OT')),
          rawElement(0x0040, 0xa160, vr, bytes),
        ])
      ),
      TEXT_VALUE
    );

  it.each([
    ['a UI padded with a NUL', 'UI', '1.2.3\0', ['1.2.3']],
    ['a UI padded with a space', 'UI', '1.2.3 ', ['1.2.3']],
    ['each UI of several', 'UI', '1.2 \\1.34\0', ['1.2', '1.34']],
    ['a text VR padded with NULs', 'LO', 'NAME\0\0', ['NAME']],
    ['each value of a CS', 'CS', ' A \\B ', ['A', 'B']],
    ['each value of an LO', 'LO', ' A \\ B\0', ['A', 'B']],
    ['a DS on both sides', 'DS', ' 1.5 \\ 2  ', ['1.5', '2']],
    ['a PN without its component groups', 'PN', ' Doe^J=^ ', ['Doe^J=^']],
    ['an LT, keeping its indent', 'LT', '  TEXT  ', ['  TEXT']],
    ['an ST, keeping its indent', 'ST', ' A\\B ', [' A\\B']],
    ['a UT, keeping its indent', 'UT', ' TEXT ', [' TEXT']],
    ['each UC, keeping its indent', 'UC', ' X \\ Y ', [' X', ' Y']],
    ['a UR, keeping its leading space', 'UR', ' u ', [' u']],
    ['an LT, keeping a closing line break', 'LT', 'A\r\n  ', ['A\r\n']],
  ])('strips %s', (_, vr, text, values) => {
    expect(textValues(vr, utf8(text))).toEqual({ kind: 'text', values });
  });

  it('strips the pad after an ISO 2022 escape back to ASCII', () => {
    const name = concatBytes([
      utf8('Yamada='),
      // ESC $ B, JIS X 0208 for the two ideographs, then ESC ( B.
      Uint8Array.of(0x1b, 0x24, 0x42, 0x3b, 0x33, 0x45, 0x44, 0x1b, 0x28, 0x42),
      utf8(' '),
    ]);

    expect(textValues('PN', name, JAPANESE_CHARACTER_SET)).toEqual({
      kind: 'text',
      values: ['Yamada=\u5c71\u7530'],
    });
  });
});

describe('findElement', () => {
  const element = (tag: string, value: string) =>
    datasetFromTags([[tag, value]]).elements[0];

  it('finds the first of a repeated tag', () => {
    const dataset: DicomDataset = {
      elements: [
        element(Tags.PatientName, 'first'),
        element(Tags.PatientName, 'second'),
      ],
    };

    expect(findElement(dataset, Tags.PatientName)?.values).toEqual(
      element(Tags.PatientName, 'first').values
    );
  });

  it('finds elements added or replaced after an earlier lookup', () => {
    const dataset: DicomDataset = {
      elements: [element(Tags.PatientName, 'a')],
    };
    expect(findElement(dataset, Tags.PixelSpacing)).toBeUndefined();

    dataset.elements.push(element(Tags.PixelSpacing, '1'));
    expect(findElement(dataset, Tags.PixelSpacing)?.values).toEqual(
      element(Tags.PixelSpacing, '1').values
    );

    dataset.elements = [element(Tags.PatientName, 'b')];
    expect(findElement(dataset, Tags.PixelSpacing)).toBeUndefined();
    expect(findElement(dataset, Tags.PatientName)?.values).toEqual(
      element(Tags.PatientName, 'b').values
    );
  });
});

describe('unreadElements', () => {
  it('names each public element, at any depth, whose value was not read', () => {
    const dataset = readPublicDataset(
      buildSlice({
        extraElements: [
          // A private sequence whose item claims more bytes than it holds.
          rawElement(
            0x0029,
            0x1010,
            'SQ',
            new Uint8Array([0xfe, 0xff, 0x00, 0xe0, 0x40, 0, 0, 0])
          ),
          UNREADABLE_PIXEL_MEASURES,
        ],
      })
    );

    expect(unreadElements(dataset)).toEqual([
      { tag: '00289110', reason: expect.stringContaining('(0028,0030)') },
    ]);
  });
});

describe('buffer values', () => {
  it('keeps only the bytes a reader decodes, measuring the rest', async () => {
    const icon = Uint8Array.from({ length: 64 }, (_, index) => index);
    const { bytes, instance } = await pixelInstance({
      bitsAllocated: 8,
      photometric: 'PALETTE COLOR',
      extra: [
        {
          tag: 0x00880200,
          vr: 'SQ',
          value: [[{ tag: 0x7fe00010, vr: 'OB', value: icon }]],
        },
        modalityLutElement([2, 0, 16], wordBytes([100, 200])),
        ...paletteElements(
          [2, 0, 8],
          [wordBytes([1, 2]), wordBytes([3, 4]), wordBytes([5, 6])]
        ),
      ],
    });
    const { dataset } = instance;
    const [iconItem] = sequenceItems(dataset, '00880200');

    expect(findElement(iconItem, '7FE00010')?.values).toEqual({
      kind: 'omitted',
      byteLength: icon.length,
    });
    expect(readModalityLut(dataset, true)).toMatchObject({
      values: Uint16Array.of(100, 200),
    });
    expect(readPalette(dataset, true)).toMatchObject({
      tables: [
        Uint16Array.of(1, 2),
        Uint16Array.of(3, 4),
        Uint16Array.of(5, 6),
      ],
    });
    expect(readDicomDataset(bytes)).toEqual(dataset);
  });
});

describe('deep nesting', () => {
  it.each([
    ['readDicomDataset', readDicomDataset],
    ['readPublicDataset', readPublicDataset],
  ])('%s names sequences nested too deeply to read', (_name, read) => {
    expect(() => read(deeplyNested(20000))).toThrow(
      'Sequences are nested too deeply to read'
    );
  });

  it('reads sequences nested a few levels deep', () => {
    expect(readDicomDataset(deeplyNested(8)).elements).toHaveLength(1);
  });
});
