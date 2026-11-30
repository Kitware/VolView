import { readDicomDataset, findElement, sequenceItems } from '../dicomDataset';
import { getDatasetTag } from '../datasetAccess';
import { getFrameTag } from '../functionalGroups';
import { readUltrasoundRegions } from '../ultrasoundRegion';
import { createDicomParser } from '../../header/dicomParser';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseDicomElements } from '../dcmjsParser';
import { PART_10_HEADER_LENGTH } from '../dicomLayout';
import { concatBytes } from '../../utils';
import { buildSlice } from '@/tests/specs/dicomElementFixtures';
import {
  pixelDataStart,
  readHeader,
  syntheticSlice,
  withoutPixelData,
} from '@/tests/dicomSourceFixtures';
import {
  part10File,
  rawElement,
  sequenceItem,
  toImplicitVr,
  stripFileMeta,
  stripPreamble,
  undefinedLengthItem,
  undefinedLengthSequence,
} from '@/tests/specs/syntheticDicom';

const PREAMBLE_LENGTH = 128;
const encode = (text: string) => new TextEncoder().encode(text);
// (0002,0000) UL occupies twelve bytes, including its value.
const GROUP_LENGTH_ELEMENT_LENGTH = 12;
const withoutGroupLength = (file: Uint8Array) =>
  concatBytes([
    file.subarray(0, PART_10_HEADER_LENGTH),
    file.subarray(PART_10_HEADER_LENGTH + GROUP_LENGTH_ELEMENT_LENGTH),
  ]);

// An empty fixed-Huffman block followed by a stored block and a final empty
// block is valid raw DEFLATE. Its first two bytes look like DICOM group 2.
const deflateWithMetaGroupPrefix = (data: Uint8Array) => {
  const header = new Uint8Array([2, 0, 0, 0, 0, 0]);
  const view = new DataView(header.buffer);
  view.setUint16(2, data.length, true);
  view.setUint16(4, 0xffff ^ data.length, true);
  return concatBytes([header, data, new Uint8Array([3, 0])]);
};

describe('file meta information', () => {
  it.each([
    { vr: 'explicit', implicitVr: false, preamble: true },
    { vr: 'implicit', implicitVr: true, preamble: true },
    { vr: 'explicit', implicitVr: false, preamble: false },
    { vr: 'implicit', implicitVr: true, preamble: false },
  ])(
    'reads $vr VR without group length (preamble: $preamble)',
    ({ implicitVr, preamble }) => {
      const file = buildSlice({ implicitVr });
      file.fill(0x41, 0, PREAMBLE_LENGTH);
      const input = withoutGroupLength(file);

      expect(
        parseDicomElements(preamble ? input : stripPreamble(input))
      ).toEqual(parseDicomElements(file));
    }
  );

  it.each([
    { groupLength: true, prefix: 'normal', deflate: deflateRawSync },
    { groupLength: false, prefix: 'normal', deflate: deflateRawSync },
    {
      groupLength: true,
      prefix: 'group 2',
      deflate: deflateWithMetaGroupPrefix,
    },
  ])(
    'reads deflated data after nonzero preamble bytes (group length: $groupLength, prefix: $prefix)',
    ({ groupLength, deflate }) => {
      const file = buildSlice();
      file.fill(0x41, 0, PREAMBLE_LENGTH);
      const meta = concatBytes([
        rawElement(0x0002, 0x0010, 'UI', encode('1.2.840.10008.1.2.1.99')),
        // The transfer syntax need not be the last file-meta element.
        rawElement(0x0002, 0x0013, 'SH', encode('VOLVIEW ')),
      ]);
      const length = new Uint8Array(4);
      new DataView(length.buffer).setUint32(0, meta.length, true);
      const input = concatBytes([
        file.subarray(0, PART_10_HEADER_LENGTH),
        ...(groupLength ? [rawElement(0x0002, 0x0000, 'UL', length)] : []),
        meta,
        deflate(stripFileMeta(file)),
      ]);

      expect(parseDicomElements(input)).toEqual(parseDicomElements(file));
    }
  );

  it.each(['1.2.840.10008.1.2.4.95', '1.2.840.10008.1.2.4.205'])(
    'inflates the data set of JPIP Referenced Deflate %s',
    async (syntax) => {
      const header = withoutPixelData(buildSlice());
      const input = part10File(
        '1.2.840.10008.5.1.4.1.1.4',
        '1.2.826.0.1.3680043.10.999.3',
        syntax,
        deflateRawSync(stripFileMeta(header))
      );

      expect(readDicomDataset(input)).toEqual(readDicomDataset(header));
      const instance = await readHeader(input, 7);
      expect(instance.dataset).toEqual(readDicomDataset(header));
      expect(instance.pixelData).toBeUndefined();
    }
  );

  it.each([false, true])(
    'reads file meta information without a transfer syntax in the syntax its data set shows (implicit: %s)',
    (implicitVr) => {
      const file = buildSlice({ implicitVr });
      const input = concatBytes([
        file.subarray(0, PART_10_HEADER_LENGTH),
        rawElement(0x0002, 0x0000, 'UL', new Uint8Array(4)),
        stripFileMeta(file),
      ]);

      expect(parseDicomElements(input)).toEqual(parseDicomElements(file));
    }
  );
});

describe('lenient headers with standards-defined values', () => {
  it.each([false, true])(
    'ignores an undersized meta group length (implicit: %s)',
    (implicitVr) => {
      const original = buildSlice({ implicitVr });
      const input = original.slice();
      new DataView(input.buffer).setUint32(PART_10_HEADER_LENGTH + 8, 0, true);
      expect(parseDicomElements(input)).toEqual(parseDicomElements(original));
    }
  );

  it('reads a defined-length SQ containing a redundant sequence delimiter', async () => {
    const value = concatBytes([
      sequenceItem(rawElement(0x0008, 0x1155, 'UI', encode('1.2.3\0'))),
      new Uint8Array([0xfe, 0xff, 0xdd, 0xe0, 0, 0, 0, 0]),
    ]);
    const bytes = buildSlice({
      extraElements: [rawElement(0x0008, 0x1140, 'SQ', value)],
    });
    const instance = await readHeader(bytes);
    expect(getDatasetTag(instance.dataset, '00280010')).toBe('4');
  });

  it('keeps a prematurely delimited SQ inside its declared boundary', async () => {
    const sequence = rawElement(
      0x0008,
      0x1140,
      'SQ',
      concatBytes([
        new Uint8Array([0xfe, 0xff, 0xdd, 0xe0, 0, 0, 0, 0]),
        rawElement(0x7fe0, 0x0010, 'OW', new Uint8Array(16)),
      ])
    );
    const trailing = rawElement(0x4008, 0x0103, 'LO', encode('AFTER '));
    const bytes = buildSlice({ extraElements: [sequence, trailing] });
    const expectedPixelStart =
      pixelDataStart(buildSlice()) + sequence.length + trailing.length;
    const parse = createDicomParser({
      stopAtElement: (group, element) => group === 0x7fe0 && element === 0x0010,
    });
    expect(parse(bytes)).toMatchObject({
      done: true,
      value: { position: expectedPixelStart },
    });

    const instance = await readHeader(bytes, 7);
    expect(getDatasetTag(instance.dataset, '40080103')).toBe('AFTER ');
    expect(instance.dataset).toEqual(readDicomDataset(bytes));
  });

  it('rejects a sequence whose declared boundary exceeds the file', async () => {
    const sequence = rawElement(
      0x0008,
      0x1140,
      'SQ',
      concatBytes([
        new Uint8Array([0xfe, 0xff, 0xdd, 0xe0, 0, 0, 0, 0]),
        new Uint8Array(16),
      ])
    );
    const base = buildSlice();
    const bytes = concatBytes([
      base.subarray(0, pixelDataStart(base)),
      sequence.subarray(0, sequence.length - 2),
    ]);
    expect(() => readDicomDataset(bytes)).toThrow('available dataset bytes');
    await expect(readHeader(bytes, 7)).rejects.toThrow(
      'available dataset bytes'
    );
  });

  it('rejects a header cut short inside an element value', async () => {
    const bytes = syntheticSlice({ studyDate: '20260101' });
    const date = new TextDecoder('latin1').decode(bytes).indexOf('20260101');
    const cut = bytes.slice(0, date + 6);
    const message = 'Element (0008,0020) needs 8 bytes; 6 remain';
    expect(() => readDicomDataset(cut)).toThrow(message);
    await expect(readHeader(cut)).rejects.toThrow(message);
  });

  it('names an element whose unknown VR declares more bytes than remain', async () => {
    const unknown = rawElement(0x0029, 0x1010, 'LO', encode('ABCDEF'));
    unknown.set(encode('  '), 4);
    const bytes = buildSlice({ extraElements: [unknown] });
    // dcmjs reads an unknown VR as UN: two reserved bytes, then 'ABCD' as a 32 bit length.
    const message = 'Element (0029,1010) needs 1145258561 bytes';
    expect(() => readDicomDataset(bytes)).toThrow(message);
    await expect(readHeader(bytes, 7)).rejects.toThrow(message);
  });

  it.each([
    { name: 'an item', itemDelimiterLength: 4, sequenceDelimiterLength: 0 },
    { name: 'a sequence', itemDelimiterLength: 0, sequenceDelimiterLength: 4 },
  ])(
    'reads past $name delimiter whose length is not zero',
    async ({ itemDelimiterLength, sequenceDelimiterLength }) => {
      const sequence = undefinedLengthSequence(
        0x0008,
        0x1140,
        undefinedLengthItem(rawElement(0x0008, 0x1155, 'UI', encode('1.2.3\0')))
      );
      const view = new DataView(sequence.buffer);
      view.setUint32(sequence.length - 12, itemDelimiterLength, true);
      view.setUint32(sequence.length - 4, sequenceDelimiterLength, true);
      const bytes = buildSlice({
        extraElements: [
          sequence,
          rawElement(0x4008, 0x0103, 'LO', encode('AFTER ')),
        ],
      });
      const instance = await readHeader(bytes, 7);
      expect(getDatasetTag(instance.dataset, '40080103')).toBe('AFTER ');
      expect(
        getDatasetTag(
          sequenceItems(instance.dataset, '00081140')[0],
          '00081155'
        )
      ).toBe('1.2.3');
      expect(instance.pixelData?.offset).toBe(pixelDataStart(bytes));
    }
  );

  it('names a sequence item that is missing its delimiter', () => {
    const sequence = undefinedLengthSequence(
      0x0008,
      0x1140,
      undefinedLengthItem(rawElement(0x0008, 0x1150, 'UI', encode('1.2.3\0')))
    );
    const base = buildSlice();
    // Drops the item and sequence delimiters.
    const bytes = concatBytes([
      base.subarray(0, pixelDataStart(base)),
      sequence.subarray(0, sequence.length - 16),
    ]);
    expect(() => readDicomDataset(bytes)).toThrow(
      'Missing delimiter of an undefined-length sequence item'
    );
  });

  it('does not recover a nested sequence past its enclosing item', async () => {
    const inner = rawElement(
      0x0008,
      0x1140,
      'SQ',
      concatBytes([
        new Uint8Array([0xfe, 0xff, 0xdd, 0xe0, 0, 0, 0, 0]),
        new Uint8Array(16),
      ])
    );
    const bytes = buildSlice({
      extraElements: [
        rawElement(0x0040, 0x0275, 'SQ', sequenceItem(inner.subarray(0, 20))),
        rawElement(0x0043, 0x1030, 'LO', encode('AFTER ')),
      ],
    });
    const dataset = readDicomDataset(bytes);
    expect(findElement(dataset, '00400275')?.values.kind).toBe('unread');
    expect(getDatasetTag(dataset, '00431030')).toBe('AFTER ');
    const instance = await readHeader(bytes, 7);
    expect(findElement(instance.dataset, '00400275')?.values.kind).toBe(
      'unread'
    );
    expect(instance.pixelData?.offset).toBe(pixelDataStart(bytes));
  });

  it('decodes a known defined-length UN using the dataset character set', () => {
    const dataset = readDicomDataset(
      concatBytes([
        rawElement(0x0008, 0x0005, 'CS', encode('ISO_IR 192')),
        rawElement(0x0010, 0x0010, 'UN', encode('M\u00dcLLER ')),
      ])
    );
    expect(getDatasetTag(dataset, '00100010')?.trim()).toBe('M\u00dcLLER');
  });

  it('reads functional groups stored as defined-length UN with implicit items', () => {
    const spacing = rawElement(
      0x0028,
      0x9110,
      'SQ',
      sequenceItem(rawElement(0x0028, 0x0030, 'DS', encode('0.5\\0.75')))
    );
    const dataset = readDicomDataset(
      concatBytes([
        rawElement(0x0008, 0x0060, 'CS', encode('CT')),
        rawElement(0x5200, 0x9229, 'UN', sequenceItem(toImplicitVr(spacing))),
      ])
    );
    expect(getFrameTag(dataset, '00280030')).toBe('0.5\\0.75');
  });

  it('starts undeclared escape runs in the first declared repertoire', () => {
    const dataset = readDicomDataset(
      buildSlice({
        specificCharacterSet: 'ISO 2022 IR 100\\ISO 2022 IR 126',
        patientNameBytes: new Uint8Array([0x52, 0xe9, 0x6d, 0x79]),
      })
    );
    expect(getDatasetTag(dataset, '00100010')).toBe('R\u00e9my');
  });

  it('preserves binary values in sequence items', () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const dataset = readDicomDataset(
      buildSlice({
        extraElements: [
          rawElement(
            0x0008,
            0x1140,
            'SQ',
            sequenceItem(rawElement(0x0029, 0x1010, 'OB', bytes))
          ),
        ],
      })
    );
    const [reference] = sequenceItems(dataset, '00081140');
    expect(findElement(reference, '00291010')!.values).toEqual({
      kind: 'bytes',
      values: [bytes],
    });
  });

  it.each([false, true])(
    'reads ultrasound calibration from the structured header (implicit: %s)',
    async (implicitVr) => {
      const bytes = buildSlice({
        implicitVr,
        modality: 'US',
        ultrasoundRegion: { physicalDeltaX: 0.05, physicalDeltaY: 0.1 },
      });
      const instance = await readHeader(bytes);
      expect(readUltrasoundRegions(instance.dataset)).toMatchObject({
        regionCount: 1,
        region: { physicalDeltaX: 0.05, physicalDeltaY: 0.1 },
      });
    }
  );
});

it.each([sequenceItem, undefinedLengthItem])(
  'reads an implicit private undefined-length sequence with %s',
  async (item) => {
    const content = toImplicitVr(
      rawElement(0x0010, 0x0010, 'PN', encode('DOE^JANE'))
    );
    const explicit = undefinedLengthSequence(0x0043, 0x1029, item(content));
    const implicit = concatBytes([
      explicit.subarray(0, 4),
      explicit.subarray(8),
    ]);
    const base = buildSlice({ implicitVr: true });
    const pixelStart = pixelDataStart(base);
    const bytes = concatBytes([
      base.subarray(0, pixelStart),
      implicit,
      base.subarray(pixelStart),
    ]);
    const dataset = readDicomDataset(bytes);
    const [privateItem] = sequenceItems(dataset, '00431029');
    expect(getDatasetTag(privateItem, '00100010')).toBe('DOE^JANE');
    const instance = await readHeader(bytes, 7);
    expect(instance.dataset).toEqual(readDicomDataset(base));
  }
);

it('decodes a known UN nested inside an explicit sequence with inherited UTF-8', () => {
  const dataset = readDicomDataset(
    concatBytes([
      rawElement(0x0008, 0x0005, 'CS', encode('ISO_IR 192')),
      rawElement(
        0x0008,
        0x1140,
        'SQ',
        sequenceItem(rawElement(0x0010, 0x0010, 'UN', encode('M\u00dcLLER ')))
      ),
    ])
  );
  const [reference] = sequenceItems(dataset, '00081140');
  expect(getDatasetTag(reference, '00100010')?.trim()).toBe('M\u00dcLLER');
});

it('stops before a known UN Pixel Data value, even when only its header is present', () => {
  const input = concatBytes([
    rawElement(0x0008, 0x0060, 'CS', encode('CT')),
    rawElement(0x7fe0, 0x0010, 'UN', new Uint8Array(16)).subarray(0, 12),
  ]);
  expect(parseDicomElements(input)).toHaveLength(1);
});
