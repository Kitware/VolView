import { describe, expect, it } from 'vitest';
import { findElement, sequenceItems } from '../../metadata/dicomDataset';
import { readDicomDataset } from '../../metadata/readDataset';
import { getDatasetTag } from '../../metadata/datasetAccess';
import { concatBytes } from '../../utils';
import { EXPLICIT_VR_LITTLE_ENDIAN } from '../../metadata/dicomLayout';
import { readInstance } from '../../instance/readInstance';
import { trackedSource } from '@/tests/byteSourceFixtures';
import {
  pixelDataStart,
  readHeader,
  syntheticSlice,
} from '@/tests/dicomSourceFixtures';
import {
  implicitElementHeader,
  part10File,
  rawElement,
  SEQUENCE_DELIMITER,
  sequenceItem,
  toImplicitVr,
  undefinedLengthItem,
  undefinedLengthSequence,
} from '@/tests/specs/syntheticDicom';

const encode = (text: string) => new TextEncoder().encode(text);
const part10 = (syntax: string, dataset: Uint8Array) =>
  part10File(
    '1.2.840.10008.5.1.4.1.1.7',
    '1.2.826.0.1.3680043.10.998.9',
    syntax,
    dataset
  );

// The fixture contains only text and SQ values; their bytes are endian-neutral.
const bigEndianElement = (bytes: Uint8Array, longLength = false) => {
  const result = bytes.slice();
  const view = new DataView(result.buffer);
  view.setUint16(0, view.getUint16(0, true));
  view.setUint16(2, view.getUint16(2, true));
  if (longLength) view.setUint32(8, view.getUint32(8, true));
  else view.setUint16(6, view.getUint16(6, true));
  return result;
};

const bigEndianItem = (element: number, length: number) => {
  const bytes = new Uint8Array(8);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, 0xfffe);
  view.setUint16(2, element);
  view.setUint32(4, length);
  return bytes;
};

describe('streamed header encodings', () => {
  it.each([
    { name: 'no meta group', meta: new Uint8Array(), fileMeta: false },
    {
      name: 'a meta group that names no transfer syntax',
      meta: rawElement(2, 2, 'UI', encode('1.2.840.10008.5.1.4.1.1.2\0')),
      fileMeta: true,
    },
  ])(
    'reads a DICM file with $name in the syntax its data set shows, up to Pixel Data',
    async ({ meta, fileMeta }) => {
      const modality = rawElement(0x0008, 0x0060, 'CS', encode('CT'));
      const pixelBytes = 64 * 1024;
      const bytes = concatBytes([
        new Uint8Array(128),
        encode('DICM'),
        meta,
        modality,
        rawElement(0x7fe0, 0x0010, 'OW', new Uint8Array(pixelBytes)),
      ]);
      const { source, stats } = trackedSource(bytes, 7);

      const instance = await readInstance(source, new AbortController().signal);

      const offset = 132 + meta.length + modality.length;
      expect(getDatasetTag(instance.dataset, '00080060')).toBe('CT');
      expect(instance.layout).toEqual({ preamble: true, fileMeta });
      expect(instance.transferSyntaxUid).toBe(EXPLICIT_VR_LITTLE_ENDIAN);
      expect(instance.pixelData).toEqual({
        offset,
        valueOffset: offset + 12,
        length: pixelBytes,
        vr: 'OW',
      });
      expect(stats.delivered).toBeLessThan(offset + 64);
    }
  );

  it.each([sequenceItem, undefinedLengthItem])(
    'passes encapsulated icon fragments inside %s to the metadata reader',
    async (item) => {
      const payload = new Uint8Array([
        0xff, 0xd8, 0xfe, 0xff, 0xdd, 0xe0, 0, 0, 0, 0, 0xff, 0xd9,
      ]);
      const pixels = undefinedLengthSequence(
        0x7fe0,
        0x0010,
        concatBytes([sequenceItem(new Uint8Array()), sequenceItem(payload)])
      );
      pixels.set(encode('OB'), 4);
      const bytes = syntheticSlice({
        extraElements: [
          undefinedLengthSequence(0x0088, 0x0200, item(pixels)),
          rawElement(0x4008, 0x0103, 'LO', encode('AFTER ')),
        ],
      });
      const { dataset } = await readHeader(bytes, 7);
      const icon = sequenceItems(dataset, '00880200')[0];
      expect(findElement(icon, '7FE00010')?.values).toEqual({
        kind: 'omitted',
        byteLength: payload.length,
      });
      expect(getDatasetTag(dataset, '40080103')).toBe('AFTER');
      expect(dataset).toEqual(readDicomDataset(bytes));
    }
  );

  it.each([
    ['Explicit', false, 12],
    ['Implicit', true, 8],
  ])(
    'does not take the Pixel Data of a defined-length icon sequence for the image (%s VR)',
    async (_name, implicitVr, headLength) => {
      const icon = rawElement(0x7fe0, 0x0010, 'OW', new Uint8Array(64));
      const bytes = syntheticSlice({
        implicitVr,
        rows: 16,
        cols: 16,
        extraElements: [rawElement(0x0088, 0x0200, 'SQ', sequenceItem(icon))],
      });
      const pixelBytes = 16 * 16 * 2;
      const instance = await readHeader(bytes, 7);
      expect(instance.pixelData).toEqual({
        offset: bytes.length - pixelBytes - headLength,
        valueOffset: bytes.length - pixelBytes,
        length: pixelBytes,
        vr: 'OW',
      });
      expect(
        findElement(sequenceItems(instance.dataset, '00880200')[0], '7FE00010')
      ).toBeDefined();
    }
  );

  it('reads a transfer syntax UID padded with a space instead of a null', async () => {
    const bytes = syntheticSlice({ implicitVr: true, rows: 4, cols: 4 });
    const uid = new TextDecoder('latin1')
      .decode(bytes)
      .indexOf('1.2.840.10008.1.2\0');
    bytes[uid + 17] = 0x20;
    const instance = await readHeader(bytes, 7);
    expect(instance.transferSyntaxUid).toBe('1.2.840.10008.1.2');
    expect(instance.pixelData).toEqual({
      offset: bytes.length - 32 - 8,
      valueOffset: bytes.length - 32,
      length: 32,
      vr: 'OW',
    });
    expect(getDatasetTag(instance.dataset, '00280010')).toBe('4');
  });

  it.each([
    {
      name: 'defined',
      sequence: (item: Uint8Array) =>
        rawElement(0x0008, 0x1140, 'SQ', sequenceItem(item)),
    },
    {
      name: 'undefined',
      sequence: (item: Uint8Array) =>
        undefinedLengthSequence(0x0008, 0x1140, undefinedLengthItem(item)),
    },
  ])(
    'reads a $name-length sequence whose item is Implicit VR in an Explicit VR file',
    async ({ sequence }) => {
      const item = toImplicitVr(
        concatBytes([
          rawElement(
            0x0008,
            0x1150,
            'UI',
            encode('1.2.840.10008.5.1.4.1.1.2\0')
          ),
          rawElement(0x0008, 0x1155, 'UI', encode('1.2.3\0')),
        ])
      );
      const bytes = syntheticSlice({
        extraElements: [
          sequence(item),
          rawElement(0x4008, 0x0103, 'LO', encode('AFTER ')),
        ],
      });
      const instance = await readHeader(bytes, 7);
      expect(instance.pixelData?.offset).toBe(pixelDataStart(bytes));
      expect(getDatasetTag(instance.dataset, '40080103')).toBe('AFTER');
      expect(
        getDatasetTag(
          sequenceItems(instance.dataset, '00081140')[0],
          '00081155'
        )
      ).toBe('1.2.3');
    }
  );

  it('reads undefined-length Big Endian items and their following attributes', async () => {
    const sequence = bigEndianElement(
      rawElement(0x0008, 0x1140, 'SQ', new Uint8Array()),
      true
    );
    new DataView(sequence.buffer).setUint32(8, 0xffffffff);
    const bytes = part10(
      '1.2.840.10008.1.2.2',
      concatBytes([
        sequence,
        bigEndianItem(0xe000, 0xffffffff),
        bigEndianElement(rawElement(8, 0x1155, 'UI', encode('1.2.3\0'))),
        bigEndianItem(0xe00d, 0),
        bigEndianItem(0xe0dd, 0),
        bigEndianElement(rawElement(0x0010, 0x0010, 'PN', encode('DOE^JANE'))),
      ])
    );
    const { dataset } = await readHeader(bytes, 7);
    expect(getDatasetTag(dataset, '00100010')).toBe('DOE^JANE');
    expect(
      getDatasetTag(sequenceItems(dataset, '00081140')[0], '00081155')
    ).toBe('1.2.3');
  });

  it('does not interpret SQ-like compressed bytes as header elements', async () => {
    // A non-final stored DEFLATE block of 0xacfe bytes has 0x53 in byte 4.
    // Its first data byte is 0x51, so a DICOM element walk sees a false SQ VR.
    const elements = concatBytes([
      rawElement(0x0051, 0x0010, 'LO', encode('TEST')),
      rawElement(0x0051, 0x1010, 'OB', new Uint8Array(0xacfe - 38)),
      rawElement(0x4008, 0x0103, 'LO', encode('AFTER ')),
    ]);
    const compressed = concatBytes([
      new Uint8Array([0, 0xfe, 0xac, 0x01, 0x53]),
      elements,
      new Uint8Array([3, 0]),
    ]);
    const bytes = part10('1.2.840.10008.1.2.1.99', compressed);
    expect(getDatasetTag(readDicomDataset(bytes), '40080103')).toBe('AFTER');
    const { dataset } = await readHeader(bytes, 7);
    expect(getDatasetTag(dataset, '40080103')).toBe('AFTER');
  });
});

const UNDEFINED = 0xffffffff;

/** An Implicit VR file whose sequence is spliced in just before Pixel Data. */
const implicitFileWith = (elements: Uint8Array) => {
  const base = syntheticSlice({ implicitVr: true, rows: 2, cols: 2 });
  const at = pixelDataStart(base);
  return concatBytes([base.subarray(0, at), elements, base.subarray(at)]);
};

describe('sequence items of an Implicit VR file', () => {
  // 20300 is 0x4f4c, whose bytes in little endian spell "LO", so the item's
  // first element looks like an Explicit VR LO from its first six bytes.
  // pydicom 3.0.2 reads each of these files as written: an implicit VR
  // sequence never holds explicit VR items.
  const text = 'A'.repeat(20300);
  const content = concatBytes([
    implicitElementHeader(0x0040, 0xa160, text.length),
    encode(text),
    toImplicitVr(rawElement(0x0040, 0xa30a, 'DS', encode('7 '))),
  ]);
  const after = toImplicitVr(
    rawElement(0x4008, 0x0103, 'LO', encode('AFTER '))
  );
  const itemForms = {
    defined: sequenceItem(content),
    undefined: undefinedLengthItem(content),
  };

  it.each([
    { sequence: 'defined', item: 'defined' },
    { sequence: 'defined', item: 'undefined' },
    { sequence: 'undefined', item: 'defined' },
    { sequence: 'undefined', item: 'undefined' },
  ] as const)(
    'reads a $item-length item in a $sequence-length sequence whose first element length spells a VR',
    async ({ sequence, item }) => {
      const items = itemForms[item];
      const bytes = implicitFileWith(
        concatBytes([
          sequence === 'defined'
            ? implicitElementHeader(0x0040, 0xa730, items.length)
            : implicitElementHeader(0x0040, 0xa730, UNDEFINED),
          items,
          sequence === 'defined' ? new Uint8Array() : SEQUENCE_DELIMITER,
          after,
        ])
      );
      const instance = await readHeader(bytes, 7);
      expect(instance.pixelData?.offset).toBe(pixelDataStart(bytes));
      expect(instance.dataset).toEqual(readDicomDataset(bytes));
      const [first] = sequenceItems(instance.dataset, '0040A730');
      expect(getDatasetTag(first, '0040A160')).toBe(text);
      expect(getDatasetTag(first, '0040A30A')).toBe('7');
      expect(getDatasetTag(instance.dataset, '40080103')).toBe('AFTER');
    }
  );
});
