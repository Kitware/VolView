import { describe, expect, it } from 'vitest';
import {
  DicomDataset,
  findElement,
  readDicomDataset,
  readPublicDataset,
  sequenceItems,
  unreadElements,
} from '../dicomDataset';
import { concatBytes } from '../../utils';
import {
  rawElement,
  sequenceItem,
  undefinedLengthItem,
  undefinedLengthSequence,
} from '@/tests/specs/syntheticDicom';
import {
  buildSlice,
  JAPANESE_NAME,
  JAPANESE_NAME_BYTES,
  MIXED_VR_ELEMENTS,
  UNREADABLE_PIXEL_MEASURES,
  UTF8_NAME,
  UTF8_NAME_BYTES,
} from '@/tests/specs/dicomElementFixtures';

const PATIENT_NAME = '00100010';
const PIXEL_SPACING = '00280030';
const IMAGE_POSITION_PATIENT = '00200032';
const SPECIFIC_CHARACTER_SET = '00080005';
const ICC_PROFILE = '00282000';
const FRAME_DIMENSION_POINTER = '0028000A';
const ULTRASOUND_REGIONS = '00186011';
const PHYSICAL_DELTA_X = '0018602C';
const REQUEST_ATTRIBUTES = '00400275';
const REFERENCED_STUDY = '00400008';
const CODE_MEANING = '00080104';
const SCHEDULED_PROCEDURE_STEP_ID = '00400009';
const CURRENT_PATIENT_LOCATION = '00380300';
const PERFORMING_PHYSICIAN_NAME = '00081050';
const STUDY_COMMENTS = '00324000';

const ascii = (text: string) => new TextEncoder().encode(text);

const item = sequenceItem;

const sequence = (group: number, element: number, items: Uint8Array) =>
  rawElement(group, element, 'SQ', items);

// (0040,0275) holding one item that itself holds a sequence, which is the
// shape an enhanced object's functional groups take.
const NESTED_SEQUENCE = sequence(
  0x0040,
  0x0275,
  item(
    concatBytes([
      sequence(
        0x0040,
        0x0008,
        item(rawElement(0x0008, 0x0104, 'LO', ascii('MEANING ')))
      ),
      rawElement(0x0040, 0x0009, 'SH', ascii('SPS1    ')),
    ])
  )
);

// A Japanese data set names the default repertoire and the extension its
// ideographic runs escape into, which is the shape real studies write.
const JAPANESE_CHARACTER_SET = 'ISO 2022 IR 6\\ISO 2022 IR 87';

// A code meaning whose UTF-8 bytes no single byte character set survives.
const UTF8_ITEM_TEXT = '\u738b ';

const valuesOf = (dataset: DicomDataset, tag: string) =>
  findElement(dataset, tag)?.values;

describe('readDicomDataset', () => {
  it('keeps the tag, VR and value multiplicity of every element', () => {
    const dataset = readDicomDataset(
      buildSlice({ pixelSpacing: [0.5, 0.75], imagePositionPatient: [0, 0, 0] })
    );

    expect(findElement(dataset, PIXEL_SPACING)).toMatchObject({
      tag: PIXEL_SPACING,
      group: 0x0028,
      element: 0x0030,
      vr: 'DS',
    });
    expect(valuesOf(dataset, PIXEL_SPACING)).toEqual({
      kind: 'text',
      values: ['0.5', '0.75'],
    });
    expect(valuesOf(dataset, IMAGE_POSITION_PATIENT)).toEqual({
      kind: 'text',
      values: ['0', '0', '0 '],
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
      values: ['SPS1    '],
    });
    expect(inner).toHaveLength(1);
    expect(valuesOf(inner[0], CODE_MEANING)).toEqual({
      kind: 'text',
      values: ['MEANING '],
    });
  });

  it.each([
    ['inherits the enclosing', []],
    [
      'declares its own',
      [rawElement(0x0008, 0x0005, 'CS', ascii('ISO_IR 192'))],
    ],
  ])('decodes an item that %s character set once', (_, localCharacterSet) => {
    const dataset = readDicomDataset(
      buildSlice({
        specificCharacterSet: 'ISO_IR 192',
        extraElements: [
          sequence(
            0x0040,
            0x0275,
            item(
              concatBytes([
                ...localCharacterSet,
                rawElement(0x0008, 0x0104, 'LO', ascii(UTF8_ITEM_TEXT)),
              ])
            )
          ),
        ],
      })
    );
    const [requested] = sequenceItems(dataset, REQUEST_ATTRIBUTES);

    expect(valuesOf(requested, CODE_MEANING)).toEqual({
      kind: 'text',
      values: [UTF8_ITEM_TEXT],
    });
  });

  it.each([
    [
      'a defined length',
      (content: Uint8Array) => sequence(0x0040, 0x0275, item(content)),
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
                rawElement(0x0008, 0x0005, 'CS', ascii(JAPANESE_CHARACTER_SET)),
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
      expect(valuesOf(requested, PATIENT_NAME)).toEqual({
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
      const [region] = sequenceItems(dataset, ULTRASOUND_REGIONS);

      expect(region.elements.map(({ tag }) => tag)).toEqual([
        '00186024',
        '00186026',
        '0018602C',
        '0018602E',
      ]);
      expect(valuesOf(region, PHYSICAL_DELTA_X)).toEqual({
        kind: 'number',
        values: [0.1],
      });
    }
  );

  it('keeps the bytes of a sequence whose items it cannot read', () => {
    // An item that claims more bytes than the sequence holds.
    const truncatedItem = new Uint8Array([
      0xfe, 0xff, 0x00, 0xe0, 0x40, 0x00, 0x00, 0x00, 0x18, 0x00, 0x24, 0x60,
    ]);
    const dataset = readDicomDataset(
      buildSlice({
        extraElements: [rawElement(0x0018, 0x6011, 'SQ', truncatedItem)],
      })
    );
    const values = valuesOf(dataset, ULTRASOUND_REGIONS);
    if (values?.kind !== 'unread') throw new Error('unexpectedly read');

    expect(values.bytes).toEqual(truncatedItem);
    expect(values.reason.length).toBeGreaterThan(0);
  });

  it('reads a buffer VR as bytes and an AT as referenced tags', () => {
    const dataset = readDicomDataset(
      buildSlice({ extraElements: MIXED_VR_ELEMENTS })
    );

    expect(valuesOf(dataset, ICC_PROFILE)).toEqual({
      kind: 'bytes',
      values: [new Uint8Array(8).fill(0x7f)],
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
    expect(valuesOf(dataset, PATIENT_NAME)).toEqual({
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
        values: ['\u4e57', '\u4e02 '],
      });
    }
  );

  it('keeps a backslash inside a single valued text VR as a character', () => {
    const dataset = readDicomDataset(
      buildSlice({
        extraElements: [rawElement(0x0032, 0x4000, 'LT', ascii('C:\\DICOM'))],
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

describe('findElement', () => {
  const element = (tag: string, value: string) => ({
    tag,
    group: parseInt(tag.slice(0, 4), 16),
    element: parseInt(tag.slice(4), 16),
    vr: 'LO',
    values: { kind: 'text' as const, values: [value] },
  });

  it('finds the first of a repeated tag', () => {
    const dataset: DicomDataset = {
      elements: [
        element(PATIENT_NAME, 'first'),
        element(PATIENT_NAME, 'second'),
      ],
    };

    expect(findElement(dataset, PATIENT_NAME)?.values).toEqual(
      element(PATIENT_NAME, 'first').values
    );
  });

  it('finds elements added or replaced after an earlier lookup', () => {
    const dataset: DicomDataset = { elements: [element(PATIENT_NAME, 'a')] };
    expect(findElement(dataset, PIXEL_SPACING)).toBeUndefined();

    dataset.elements.push(element(PIXEL_SPACING, '1'));
    expect(findElement(dataset, PIXEL_SPACING)?.values).toEqual(
      element(PIXEL_SPACING, '1').values
    );

    dataset.elements = [element(PATIENT_NAME, 'b')];
    expect(findElement(dataset, PIXEL_SPACING)).toBeUndefined();
    expect(findElement(dataset, PATIENT_NAME)?.values).toEqual(
      element(PATIENT_NAME, 'b').values
    );
  });
});

describe('unreadElements', () => {
  it('names each public element, at any depth, whose value was not read', () => {
    const dataset = readPublicDataset(
      buildSlice({
        extraElements: [
          // A private sequence whose item claims more bytes than it holds.
          sequence(
            0x0029,
            0x1010,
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
