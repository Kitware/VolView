import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

import { getDatasetTag } from '@/src/dicom/core/metadata/datasetAccess';
import { readBytes } from '@/src/dicom/core/source/byteSource';
import { readDicomDataset } from '@/src/dicom/core/metadata/readDataset';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { ultrasoundCalibration } from '@/src/dicom/core/metadata/ultrasoundRegion';
import type { DataSource } from '@/src/io/import/dataSource';
import { fileToDataSource, sourceIdentity } from '@/src/io/import/dataSource';
import { instanceIdentity } from '@/src/dicom/core/collections/instanceRegistry';
import defaultHandler, {
  dicomHandler,
} from '@/src/io/import/processors/handleDicom';
import type { ImportContext } from '@/src/io/import/common';
import { importDataSources } from '@/src/io/import/importDataSources';
import { FILE_EXT_TO_MIME } from '@/src/io/mimeTypes';
import { MessageType, useMessageStore } from '@/src/store/messages';
import { Skip } from '@/src/utils/evaluateChain';
import {
  part10File,
  stripFileMeta,
  stripPreamble,
  structuredReport,
} from '@/tests/specs/syntheticDicom';
import { concatBytes } from '@/src/dicom/core/utils';
import { syntheticSlice, withoutPixelData } from '@/tests/dicomSourceFixtures';
import { bytesFetcher } from '@/tests/fetcherFixtures';
import { nativePixelDicom } from '@/tests/nativePixelDicom';
import { UNREADABLE_PIXEL_MEASURES } from '@/tests/specs/dicomElementFixtures';

const dicomFile = (bytes: Uint8Array, name = 'slice.dcm') =>
  new File([bytes as BlobPart], name, { type: FILE_EXT_TO_MIME.dcm });

const REGION = { physicalDeltaX: 0.0625, physicalDeltaY: 0.125 };

const fileSource = (bytes: Uint8Array, name = 'slice.dcm'): DataSource =>
  fileToDataSource(dicomFile(bytes, name));

const uriSource = (bytes: Uint8Array, name = 'slice.dcm'): DataSource => ({
  type: 'uri',
  uri: `https://example.com/${name}`,
  name,
  mime: FILE_EXT_TO_MIME.dcm,
  fetcher: bytesFetcher(bytes),
});

const kinds = [
  { kind: 'file', source: fileSource },
  { kind: 'uri', source: uriSource },
] as const;

/** A member of a zip file, as the archive handler hands it on. */
const archiveMemberSource = (
  bytes: Uint8Array,
  name = 'slice.dcm'
): DataSource => ({
  ...fileSource(bytes, name),
  parent: {
    type: 'archive',
    path: `series/${name}`,
    parent: fileToDataSource(
      new File(['zip'], 'series.zip', { type: 'application/zip' })
    ),
  },
});

const instanceOf = (result: unknown) => {
  const intermediate = result as { type: string; dataSources: DataSource[] };
  expect(intermediate.type).toBe('intermediate');
  expect(intermediate.dataSources).toHaveLength(1);
  const [source] = intermediate.dataSources;
  if (source.type !== 'dicom') throw new Error('expected a DICOM source');
  return source;
};

// Synthetic slices carry no private elements, so the instance keeps them all.
const headerOf = readDicomDataset;

/** The app's handler, each call made as an import of its own. */
const handleDicom = (dataSource: DataSource) => defaultHandler(dataSource, {});

/**
 * A handler that records each notice it gives as [title, details]. Calls
 * without a context of their own share one import.
 */
const noticing = () => {
  const notices: [string, string][] = [];
  const handler = dicomHandler((title, details) => {
    notices.push([title, details]);
  });
  const oneImport: ImportContext = {};
  const handle = (dataSource: DataSource, context = oneImport) =>
    handler(dataSource, context);
  return { handle, notices };
};

describe('handleDicom', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(kinds)('emits an instance for a $kind source', async ({ source }) => {
    const bytes = syntheticSlice({ patientName: 'DOE^JOHN' });

    const { instance } = instanceOf(await handleDicom(source(bytes)));

    expect(instance.dataset).toEqual(headerOf(bytes));
  });

  it.each(kinds)(
    'reads a $kind source that has no preamble without comment',
    async ({ source }) => {
      const bytes = syntheticSlice({ patientName: 'DOE^JOHN' });
      const { handle, notices } = noticing();

      const { instance } = instanceOf(
        await handle(source(stripPreamble(bytes), 'bare.dcm'))
      );

      expect(instance.dataset).toEqual(headerOf(bytes));
      expect(notices).toEqual([]);
    }
  );

  it('reads a bare data set without a notification', async () => {
    const bytes = syntheticSlice({ patientName: 'DOE^JOHN' });
    const { handle, notices } = noticing();

    const { instance } = instanceOf(
      await handle(fileSource(stripFileMeta(bytes), 'bare.dcm'))
    );

    expect(instance.dataset).toEqual(headerOf(bytes));
    expect(notices).toEqual([]);
  });

  it('says once that an element could not be read', async () => {
    const bytes = syntheticSlice({
      extraElements: [UNREADABLE_PIXEL_MEASURES],
    });
    const { handle, notices } = noticing();

    instanceOf(await handle(fileSource(bytes, 'first.dcm')));
    instanceOf(await handle(fileSource(bytes, 'second.dcm')));

    expect(notices).toHaveLength(1);
    const [[title, details]] = notices;
    expect(title).toBe('A DICOM element could not be read');
    expect(details).toContain('first.dcm');
    expect(details).toContain('(0028,9110)');
  });

  it.each([
    {
      shape: 'file meta that names the other VR form',
      file: () =>
        part10File(
          '1.2.840.10008.5.1.4.1.1.4',
          '1.2.826.0.1.3680043.10.998.3',
          '1.2.840.10008.1.2.1',
          stripFileMeta(syntheticSlice({ implicitVr: true }))
        ),
    },
    {
      shape: 'a DICM prefix and no file meta',
      file: () =>
        concatBytes([
          new Uint8Array(128),
          new TextEncoder().encode('DICM'),
          stripFileMeta(syntheticSlice({ implicitVr: true })),
        ]),
    },
  ])('reads a file with $shape without a notification', async ({ file }) => {
    const expected = syntheticSlice({ implicitVr: true });
    const { handle, notices } = noticing();

    const { instance } = instanceOf(await handle(fileSource(file(), 'a.dcm')));

    expect(instance.dataset).toEqual(headerOf(expected));
    expect(notices).toEqual([]);
  });

  it.each(kinds)(
    'names a $kind instance by its source in load messages',
    async ({ source }) => {
      const { instance } = instanceOf(
        await handleDicom(source(syntheticSlice(), 'named.dcm'))
      );

      expect(instance.source.name).toBe('named.dcm');
    }
  );

  it.each([...kinds, { kind: 'archive member', source: archiveMemberSource }])(
    'gives a $kind instance without a SOP Instance UID a key from its source',
    async ({ source }) => {
      const dataSource = source(syntheticSlice({ sopUid: '' }));
      const read = async () =>
        instanceOf(await handleDicom(dataSource)).instance;

      const first = await read();
      const again = await read();

      expect(first.key).toBe(sourceIdentity(dataSource));
      expect(first.key).toMatch(/^(file|uri|archive):/);
      // Two reads of one source are two copies of one instance.
      expect(again).not.toBe(first);
      expect(instanceIdentity(again)).toBe(instanceIdentity(first));
    }
  );

  it('gives no key to an instance with a SOP Instance UID', async () => {
    const { instance } = instanceOf(
      await handleDicom(fileSource(syntheticSlice()))
    );

    expect(instance).not.toHaveProperty('key');
  });

  it('reads the same metadata from a file and from a uri', async () => {
    const bytes = syntheticSlice({ patientName: 'DOE^JOHN', modality: 'CT' });

    const fromFile = instanceOf(await handleDicom(fileSource(bytes)));
    const fromUri = instanceOf(await handleDicom(uriSource(bytes)));

    expect(fromFile.instance.dataset).toEqual(fromUri.instance.dataset);
    expect(fromUri.parent).not.toHaveProperty('fetcher');
  });

  it.each(kinds)(
    'reads every byte of the $kind source back from its instance',
    async ({ source }) => {
      const bytes = syntheticSlice();
      // A uri instance fetches its bytes again rather than keeping them.
      vi.stubGlobal('fetch', async () => new Response(bytes as BlobPart));

      const { instance } = instanceOf(await handleDicom(source(bytes)));
      const read = await readBytes(
        instance.source,
        new AbortController().signal
      );

      expect(read).toEqual(bytes);
    }
  );

  it.each(kinds)(
    'carries ultrasound regions on a $kind source',
    async ({ source }) => {
      const bytes = syntheticSlice({
        modality: 'US',
        ultrasoundRegion: REGION,
      });

      const { instance } = instanceOf(await handleDicom(source(bytes)));

      expect(ultrasoundCalibration(instance.dataset)).toEqual({
        spacing: [0.625, 1.25],
        declared: true,
      });
    }
  );

  it.each(kinds)(
    'skips an RT modality on a $kind source and warns',
    async ({ source, kind }) => {
      const name = `rt-${kind}.dcm`;
      const bytes = withoutPixelData(syntheticSlice({ modality: 'RTSTRUCT' }));
      const { handle, notices } = noticing();

      const result = await handle(source(bytes, name));

      expect(result).toEqual({
        type: 'ok',
        dataSource: expect.objectContaining({ type: kind }),
      });
      expect(notices).toHaveLength(1);
      const [[title]] = notices;
      expect(title).toContain('RTSTRUCT');
      expect(title).toContain(name);
    }
  );

  it('skips objects that hold no image and says so once', async () => {
    const report = structuredReport();

    const { handle, notices } = noticing();

    const results = [
      await handle(fileSource(report, 'report.dcm')),
      await handle(fileSource(report, 'second.dcm')),
    ];

    expect(results).toMatchObject([{ type: 'ok' }, { type: 'ok' }]);
    expect(notices.map(([title]) => title)).toEqual([
      'DICOM file report.dcm holds no image (modality SR). It will be skipped.',
    ]);
  });

  it('reads DICOM only as part of an import', async () => {
    const source = fileSource(syntheticSlice());

    await expect(defaultHandler(source)).rejects.toThrow(/part of an import/);
  });

  it('says again in a later import why it skips a kind of object', async () => {
    const structures = withoutPixelData(
      syntheticSlice({ modality: 'RTSTRUCT' })
    );
    const { handle, notices } = noticing();
    const first: ImportContext = {};
    const second: ImportContext = {};

    await handle(fileSource(structures, 'first-a.dcm'), first);
    await handle(fileSource(structures, 'first-b.dcm'), first);
    await handle(fileSource(structures, 'second.dcm'), second);

    expect(notices.map(([title]) => title)).toEqual([
      'DICOM RTSTRUCT modality is not supported. File first-a.dcm will be skipped.',
      'DICOM RTSTRUCT modality is not supported. File second.dcm will be skipped.',
    ]);
  });

  it('says again in a later import that an element could not be read', async () => {
    const bytes = syntheticSlice({
      extraElements: [UNREADABLE_PIXEL_MEASURES],
    });
    const { handle, notices } = noticing();

    instanceOf(await handle(fileSource(bytes, 'first.dcm'), {}));
    instanceOf(await handle(fileSource(bytes, 'second.dcm'), {}));

    expect(notices).toHaveLength(2);
    expect(notices[1][1]).toContain('second.dcm');
  });

  it('warns once per call of importDataSources', async () => {
    const report = structuredReport();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const warnings = () =>
      useMessageStore()
        .messages.filter(({ type }) => type === MessageType.Warning)
        .map(({ title }) => title);

    await importDataSources([
      fileSource(report, 'a.dcm'),
      fileSource(report, 'b.dcm'),
    ]);
    expect(warnings()).toHaveLength(1);
    await importDataSources([fileSource(report, 'c.dcm')]);

    expect(warnings()).toHaveLength(2);
    expect(warnings()[1]).toContain('c.dcm');
  });

  it('loads an RT Image, which holds a plain image', async () => {
    const bytes = syntheticSlice({ modality: 'RTIMAGE' });
    const { handle, notices } = noticing();

    const { instance } = instanceOf(await handle(fileSource(bytes)));

    expect(instance.dataset).toEqual(headerOf(bytes));
    expect(instance.pixelData).not.toBeUndefined();
    expect(notices).toEqual([]);
  });

  it('does not skip a non-RT modality whose name starts with R', async () => {
    const bytes = syntheticSlice({ modality: 'RG' });
    const { handle, notices } = noticing();

    const { instance } = instanceOf(await handle(fileSource(bytes)));

    expect(getDatasetTag(instance.dataset, Tags.Modality)).toBe('RG');
    expect(notices).toEqual([]);
  });

  it('skips a file source that is not DICOM', async () => {
    const source: DataSource = {
      type: 'file',
      file: new File([new Uint8Array(4)], 'volume.nrrd', {
        type: FILE_EXT_TO_MIME.nrrd,
      }),
      fileType: FILE_EXT_TO_MIME.nrrd,
    };

    expect(await handleDicom(source)).toBe(Skip);
  });

  it('skips a uri source that is not DICOM', async () => {
    const source: DataSource = {
      type: 'uri',
      uri: 'https://example.com/volume.nrrd',
      name: 'volume.nrrd',
      mime: FILE_EXT_TO_MIME.nrrd,
    };

    expect(await handleDicom(source)).toBe(Skip);
  });

  it.each([
    {
      header: 'Rows of zero',
      bytes: () => nativePixelDicom({ rows: 0 }),
      reason: /Rows, Columns or Samples per Pixel/,
    },
    {
      header: 'uncompressed samples deeper than Bits Allocated',
      bytes: () => nativePixelDicom({ bitsStored: 20, highBit: 15 }),
      reason: /Bits Stored 20/,
    },
  ])('names a file whose header has $header', async ({ bytes, reason }) => {
    const refused = handleDicom(fileSource(bytes(), 'refused.dcm'));

    await expect(refused).rejects.toThrow(/refused\.dcm/);
    await expect(refused).rejects.toThrow(reason);
  });

  it.each([
    ['a single frame', undefined, 2 * 3 * 2],
    ['frames', 3, (5 * 2 + 2) * 3 * 2],
  ])('reads %s whose Pixel Data runs short', async (_name, frames, length) => {
    const bytes = nativePixelDicom({ frames, heldRows: 2 });

    const { instance } = instanceOf(await handleDicom(fileSource(bytes)));

    expect(instance.pixelData?.length).toBe(length);
  });

  // Codecs judge the header's bit depths too, so no decoder could read it.
  it('refuses an encapsulated file that declares no usable Bits Stored', async () => {
    const bytes = nativePixelDicom({
      transferSyntaxUid: '1.2.840.10008.1.2.4.90',
      bitsStored: 0,
      highBit: 0,
    });

    await expect(handleDicom(fileSource(bytes))).rejects.toThrow(
      /Bits Stored 0/
    );
  });

  it.each(kinds)(
    'names the $kind source when its bytes are not DICOM',
    async ({ source }) => {
      const broken = source(new Uint8Array(512), 'broken.dcm');

      await expect(handleDicom(broken)).rejects.toThrow(/broken\.dcm/);
    }
  );
});
