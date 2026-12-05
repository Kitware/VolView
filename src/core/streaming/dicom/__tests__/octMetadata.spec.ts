import { deflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import { fromBlob, fromUrl } from '@/src/dicom/core/source/byteSource';
import { readInstance } from '@/src/dicom/core/instance/readInstance';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import {
  isOCTDataset,
  octAcquisitionReason,
  OPHTHALMIC_TOMOGRAPHY_SOP,
  OPHTHALMIC_BSCAN_ANALYSIS_SOP,
  OPHTHALMIC_EN_FACE_SOP,
} from '@/src/core/streaming/dicom/octMetadata';
import { trackedSource } from '@/tests/byteSourceFixtures';
import { datasetFromTags } from '@/tests/dicomDataset';
import { volumeOf } from '@/tests/unit/octFixture';

import reference from '@/tests/fixtures/oct/reference.json';
import {
  createSyntheticOCT,
  element,
  enhancedFile,
  sequence,
} from '@/tests/fixtures/oct/dicom';

const fixtureBytes = (...options: Parameters<typeof createSyntheticOCT>) =>
  new Uint8Array(createSyntheticOCT(...options));

const never = new AbortController().signal;

/** What en face reads from one file: its OCT gate and the loader's grid. */
async function readEnFace(file: Blob) {
  const instance = await readInstance(fromBlob(file), never);
  const { spacing, direction, origin, reconstruction } = volumeOf([instance]);
  return {
    reason: octAcquisitionReason(instance.dataset),
    spacing,
    direction,
    origin,
    reconstruction,
  };
}

const readBytes = (bytes = fixtureBytes()) =>
  readEnFace(new Blob([bytes as BlobPart]));

const reasonOf = async (file: Blob) => (await readEnFace(file)).reason;

describe('OCT DICOM activation', () => {
  const isOCT = (tags: [string, string][]) =>
    isOCTDataset(datasetFromTags(tags));

  it('recognizes ophthalmic tomography and OCT B-scan analysis SOP classes', () => {
    expect(isOCT([[Tags.SOPClassUID, OPHTHALMIC_TOMOGRAPHY_SOP]])).toBe(true);
    expect(isOCT([[Tags.SOPClassUID, OPHTHALMIC_BSCAN_ANALYSIS_SOP]])).toBe(
      true
    );
    expect(isOCT([[Tags.Modality, 'OPT ']])).toBe(true);
    expect(isOCT([[Tags.Modality, 'OPT\0']])).toBe(true);
  });

  it('does not activate a volume projection for an existing enface image', () => {
    expect(
      isOCT([
        [Tags.SOPClassUID, OPHTHALMIC_EN_FACE_SOP],
        [Tags.Modality, 'OPT'],
      ])
    ).toBe(false);
  });

  it.each(['OCT', 'OT', 'CT', 'MR', 'OP'])(
    'does not treat modality %s alone as an OCT volume',
    (modality) => {
      expect(isOCT([[Tags.Modality, modality]])).toBe(false);
    }
  );

  it('applies no OCT gate to non-OCT metadata', async () => {
    const bytes = fixtureBytes({
      scanPattern: '128282',
      set: { '00080016': '1.2.840.10008.5.1.4.1.1.2', '00080060': 'CT' },
    });
    expect((await readBytes(bytes)).reason).toBeUndefined();
  });
});

describe('OCT acquisition gates', () => {
  it('reads the generated OCT fixture as a regular raster', async () => {
    const reading = await readBytes();
    expect(reading.reason).toBeUndefined();
    expect(reading.reconstruction.kind).toBe('regular');
    reading.spacing.forEach((value, axis) =>
      expect(value).toBeCloseTo(reference.spacing[axis], 10)
    );
    expect(reading.direction).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    expect(reading.origin).toEqual([0, 0, 0]);
  });

  it('rejects declared scan patterns such as radial scans', async () => {
    const bytes = fixtureBytes({ scanPattern: '128282' });
    expect((await readBytes(bytes)).reason).toMatch(/scan pattern/);
  });

  it.each([
    ['128280', undefined],
    ['128282', /scan pattern/],
  ])(
    'reads B-scan analysis scan pattern %s from its acquisition parameters',
    async (pattern, reason) => {
      const file = enhancedFile(
        [{}, {}],
        [
          element('00180088', 'DS', '0.2'),
          sequence('00221640', [
            sequence('00221618', [element('00080100', 'SH', pattern)]),
          ]),
        ],
        { set: { '00080016': OPHTHALMIC_BSCAN_ANALYSIS_SOP } }
      );
      const found = await reasonOf(file);
      if (reason) expect(found).toMatch(reason);
      else expect(found).toBeUndefined();
    }
  );

  it('reads nested acquisition scan patterns with implicit VR', async () => {
    const implicit = (encoded: Uint8Array) =>
      Buffer.concat([encoded.subarray(0, 4), encoded.subarray(8)]);
    const attribute = (tag: string, value: string) =>
      implicit(element(tag, 'OB', value));
    const file = new Blob([
      Buffer.alloc(128),
      Buffer.from('DICM'),
      element('00020010', 'UI', '1.2.840.10008.1.2'),
      attribute('00080016', OPHTHALMIC_BSCAN_ANALYSIS_SOP),
      attribute('00280008', '2'),
      attribute('00180088', '0.2'),
      implicit(
        sequence('00221640', [
          implicit(sequence('00221618', [attribute('00080100', '128282')])),
        ])
      ),
    ]);
    expect(await reasonOf(file)).toMatch(/scan pattern/);
  });

  it('rejects multiple acquisition patterns', async () => {
    const raster = sequence('00221618', [element('00080100', 'SH', '128280')]);
    const file = enhancedFile(
      [{}, {}],
      [element('00180088', 'DS', '0.2'), sequence('00221640', [raster, raster])]
    );
    expect(await reasonOf(file)).toMatch(/scan pattern/);
  });

  it('rejects a volume marked unsuitable for volumetric processing', async () => {
    const bytes = fixtureBytes({ set: { '00221622': 'NO' } });
    expect((await readBytes(bytes)).reason).toMatch(/unsuitable/);
  });

  it('rejects a per-frame geometry count that disagrees with NumberOfFrames', async () => {
    const bytes = fixtureBytes({ set: { '00280008': '31' } });
    expect((await readBytes(bytes)).reason).toMatch(/Number of Frames/);
  });

  it('rejects a corrupt OCT header', async () => {
    await expect(readEnFace(new Blob(['corrupt OCT']))).rejects.toThrow();
  });
});

describe('OCT headers across encodings and sources', () => {
  const frames = [{ position: '0\\0\\0' }, { position: '0\\0\\0.2' }];

  it('stops streaming after large OCT headers before the pixel payload', async () => {
    const file = new Blob([
      enhancedFile(frames, [
        element('00111010', 'OB', new Uint8Array(2 * 1024 * 1024)),
      ]),
      element('7fe00010', 'OW', new Uint8Array(16 * 1024 * 1024)),
    ]);
    const { source, stats } = trackedSource(
      new Uint8Array(await file.arrayBuffer()),
      64 * 1024
    );
    const instance = await readInstance(source, never);
    const { origin, reconstruction } = volumeOf([instance]);
    expect(origin).toEqual([0, 0, 0]);
    expect(reconstruction).toEqual({ kind: 'regular', sliceSpacing: 0.2 });
    expect(stats.delivered).toBeLessThan(file.size / 2);
  });

  it.each([64 * 1024, 2 * 1024 * 1024])(
    'retains geometry after metadata ending at byte %s',
    async (end) => {
      const empty = new Uint8Array(
        await enhancedFile(frames, [
          element('00111010', 'OB', new Uint8Array()),
        ]).arrayBuffer()
      );
      const emptyElement = element('00111010', 'OB', new Uint8Array());
      const start =
        Buffer.from(empty).indexOf(emptyElement) + emptyElement.length;
      const header = enhancedFile(frames, [
        element('00111010', 'OB', new Uint8Array(end - start)),
      ]);
      const file = new Blob([
        header,
        element('7fe00010', 'OW', new Uint8Array(2)),
      ]);
      expect(await readEnFace(file)).toEqual(
        await readEnFace(enhancedFile(frames))
      );
    }
  );

  it('uses the complete deflated stream when it exceeds the header probe', async () => {
    const bytes = fixtureBytes({
      deflate: (dataset) => deflateRawSync(dataset, { level: 0 }),
    });
    expect(bytes.length).toBeGreaterThan(64 * 1024);
    expect(await readBytes(bytes)).toEqual(await readBytes());
  });

  it('reads deflated Explicit VR geometry with the required trailing NULL padding', async () => {
    const source = new Uint8Array(await enhancedFile(frames).arrayBuffer());
    let streamLength = 0;
    const deflate = (dataset: Uint8Array) => {
      expect(dataset.length).toBeLessThan(65536);
      // A final stored DEFLATE block adds five bytes to the even DICOM dataset.
      const header = Buffer.alloc(5);
      header[0] = 1;
      header.writeUInt16LE(dataset.length, 1);
      header.writeUInt16LE(~dataset.length & 0xffff, 3);
      const stream = Buffer.concat([header, dataset]);
      streamLength = stream.length;
      return stream;
    };
    const bytes = new Uint8Array(
      await enhancedFile(frames, [], { deflate }).arrayBuffer()
    );
    expect(streamLength % 2).toBe(1);
    expect(bytes.length % 2).toBe(0);
    expect(bytes.at(-1)).toBe(0);
    expect(await readBytes(bytes)).toEqual(await readBytes(source));
  });

  it('rejects a truncated deflated dataset', async () => {
    const bytes = fixtureBytes({ deflate: true });
    await expect(readBytes(bytes.subarray(0, -10))).rejects.toThrow();
  });

  it.each([
    { preamble: 0x20, groupLength: true },
    { preamble: 0xff, groupLength: true },
    { preamble: 0, groupLength: false },
  ])('reads deflated geometry with %j', async ({ preamble, groupLength }) => {
    let bytes = Buffer.from(fixtureBytes({ deflate: true }));
    bytes.fill(preamble, 0, 128);
    if (!groupLength)
      bytes = Buffer.concat([bytes.subarray(0, 132), bytes.subarray(144)]);
    expect(await readBytes(bytes)).toEqual(await readBytes());
  });

  it.each([false, true])(
    'matches file and HTTP OCT metadata, deflated=%s',
    async (deflated) => {
      const bytes = new Uint8Array(createSyntheticOCT({ deflate: deflated }));
      const fetch = vi.fn(
        async () =>
          new Response(bytes, {
            headers: { 'Content-Length': String(bytes.length) },
          })
      );
      const instances = await Promise.all(
        [
          fromBlob(new File([bytes], 'oct.dcm')),
          fromUrl('https://example.test/oct.dcm', { fetch }),
        ].map((source) => readInstance(source, never))
      );
      const [file, http] = instances.map((instance) => ({
        reason: octAcquisitionReason(instance.dataset),
        spacing: volumeOf([instance]).spacing,
      }));
      expect(file).toEqual(http);
      expect(file.reason).toBeUndefined();
      expect(file.spacing.slice(0, 2)).toEqual([0.046875, 0.0104]);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  );
});
