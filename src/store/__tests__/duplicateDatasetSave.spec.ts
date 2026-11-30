import { datasetFromTags, instanceFor } from '@/tests/dicomDataset';
import { beforeEach, describe, expect, it } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import JSZip from 'jszip';
import { useDatasetStore } from '@/src/store/datasets';
import {
  isRemoteDataSource,
  uriToDataSource,
  type DataSource,
} from '@/src/io/import/dataSource';
import {
  normalizeManifest,
  MANIFEST_VERSION,
} from '@/src/io/state-file/serialize';
import type { Manifest } from '@/src/io/state-file/schema';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { FILE_EXT_TO_MIME } from '@/src/io/mimeTypes';
import type { ByteSource } from '@/src/dicom/core/source/byteSource';
import { importDicomInstanceSources } from '@/src/io/import/importDataSources';
import { useDICOMStore } from '@/src/store/datasets-dicom';
import { untilLoaded } from '@/src/composables/untilLoaded';
import {
  imageFactory,
  sliceFor,
} from '@/src/store/__tests__/dicomImportFixtures';

/** Saves the dataset store into a fresh manifest and zip. */
const save = async () => {
  const zip = new JSZip();
  const manifest = {
    version: MANIFEST_VERSION,
    datasets: [],
    dataSources: [],
    datasetFilePath: {},
  } as Manifest;
  await useDatasetStore().serialize({ zip, manifest });
  return { zip, manifest };
};

/** The saved collection of the manifest's only dataset. */
const savedCollection = (manifest: Manifest) => {
  const id = manifest.datasets![0].dataSourceId;
  const collection = manifest.dataSources.find((source) => source.id === id);
  if (collection?.type !== 'collection') throw new Error('Expected collection');
  return collection;
};

// ---------------------------------------------------------------------------
// Regression: importing the same data twice (e.g. dragging the same DICOM
// folder in again) yields the same dataID. The provenance list must not grow a
// duplicate entry for it — a duplicate dataset id makes validateCoreGraph
// abort the save that used to succeed.
// ---------------------------------------------------------------------------

describe('dataset provenance dedup on re-import', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('re-adding an already-loaded dataID neither duplicates it nor aborts save', async () => {
    const store = useDatasetStore();
    const dataSource = uriToDataSource('https://ex/ct.nrrd', 'ct.nrrd');
    store.addDataSources([{ dataID: 'vol-1', dataSource }]);
    store.addDataSources([{ dataID: 'vol-1', dataSource }]);

    const { zip, manifest } = await save();

    expect(manifest.datasets).toHaveLength(1);
    expect(() => normalizeManifest(manifest, zip)).not.toThrow();
  });

  const dicomCollection = (
    instances: string[],
    parent: (instance: string) => DataSource
  ): DataSource => ({
    type: 'collection',
    sources: instances.map((instance) => ({
      type: 'dicom',
      instance: instanceFor(datasetFromTags([[Tags.SOPInstanceUID, instance]])),
      parent: parent(instance),
    })),
  });

  const dicomBatch = (instances: string[]) =>
    dicomCollection(instances, (instance) =>
      uriToDataSource(
        `https://ex/series/${instance}.dcm`,
        `${instance}.dcm`,
        FILE_EXT_TO_MIME.dcm
      )
    );

  const localDicomBatch = (instances: string[]) =>
    dicomCollection(instances, (instance) => ({
      type: 'file',
      file: new File([instance], `${instance}.dcm`, {
        type: FILE_EXT_TO_MIME.dcm,
        lastModified: 1,
      }),
      fileType: FILE_EXT_TO_MIME.dcm,
    }));

  // A re-import reports every member the volume now holds, so the later
  // collection is the complete one.
  it('saves the membership the latest import reports for a dataset', async () => {
    const store = useDatasetStore();
    store.addDataSources([
      { dataID: 'series-1', dataSource: dicomBatch(['sop-1', 'sop-2']) },
    ]);
    store.addDataSources([
      {
        dataID: 'series-1',
        dataSource: dicomBatch(['sop-1', 'sop-2', 'sop-3', 'sop-4']),
      },
    ]);

    const { zip, manifest } = await save();

    expect(manifest.datasets).toHaveLength(1);
    expect(savedCollection(manifest).sources).toHaveLength(4);
    expect(() => normalizeManifest(manifest, zip)).not.toThrow();
  });

  it('deduplicates repeated DICOM instances by SOP Instance UID', async () => {
    const store = useDatasetStore();
    store.addDataSources([
      { dataID: 'series-1', dataSource: dicomBatch(['sop-1', 'sop-2']) },
    ]);
    store.addDataSources([
      { dataID: 'series-1', dataSource: dicomBatch(['sop-1', 'sop-2']) },
    ]);

    const { manifest } = await save();

    expect(savedCollection(manifest).sources).toHaveLength(2);
  });

  it('drops a member a replan moved to another dataset', () => {
    const store = useDatasetStore();
    store.addDataSources([
      { dataID: 'series-1', dataSource: dicomBatch(['sop-1', 'sop-2']) },
    ]);
    store.addDataSources([
      { dataID: 'series-1', dataSource: dicomBatch(['sop-1']) },
    ]);

    const source = store.getDataSource('series-1');
    if (source?.type !== 'collection') throw new Error('Expected collection');
    expect(source.sources).toHaveLength(1);
  });

  it('keeps remote provenance for a member the re-import supplies locally', () => {
    const store = useDatasetStore();
    store.addDataSources([
      { dataID: 'series-1', dataSource: dicomBatch(['sop-1', 'sop-2']) },
    ]);
    store.addDataSources([
      { dataID: 'series-1', dataSource: localDicomBatch(['sop-1', 'sop-2']) },
    ]);

    expect(isRemoteDataSource(store.getDataSource('series-1'))).toBe(true);
  });

  it('replaces local provenance when the same instances are re-imported remotely', () => {
    const store = useDatasetStore();
    store.addDataSources([
      { dataID: 'series-1', dataSource: localDicomBatch(['sop-1', 'sop-2']) },
    ]);
    store.addDataSources([
      { dataID: 'series-1', dataSource: dicomBatch(['sop-1', 'sop-2']) },
    ]);

    expect(isRemoteDataSource(store.getDataSource('series-1'))).toBe(true);
  });
});

describe('saved provenance of a re-imported DICOM series', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  const unreadable: ByteSource = {
    read: () =>
      new ReadableStream({
        start: (controller) => controller.error(new Error('unreadable')),
      }),
  };

  /** A slice dropped as a local file whose saved bytes are `content`. */
  const localSlice = (
    sop: string,
    z: number,
    content: string,
    source?: ByteSource
  ) => ({
    type: 'dicom' as const,
    instance: sliceFor({ sop, z, source }),
    parent: {
      type: 'file' as const,
      file: new File([content], `${sop}.dcm`),
      fileType: FILE_EXT_TO_MIME.dcm,
    },
  });

  const importer = () => {
    const { createImage } = imageFactory();
    return (sources: ReturnType<typeof localSlice>[]) =>
      importDicomInstanceSources(sources, (instances, hooks) =>
        useDICOMStore().importInstances(instances, { createImage, ...hooks })
      );
  };

  const savedContents = async () => {
    const { zip, manifest } = await save();
    return Promise.all(
      Object.values(manifest.datasetFilePath!).map((path) =>
        zip.file(path)!.async('string')
      )
    );
  };

  it('saves the copy a slice that failed to load was read from', async () => {
    const load = importer();
    const [{ dataID }] = load([
      localSlice('a', 0, 'a original'),
      localSlice('b', 1, 'b unreadable', unreadable),
    ]).loadables;
    await untilLoaded(dataID);

    load([localSlice('a', 0, 'a copy'), localSlice('b', 1, 'b copy')]);
    await untilLoaded(dataID);

    const saved = await savedContents();
    expect(saved).toContain('b copy');
    expect(saved).not.toContain('b unreadable');
  });

  it('saves the files a loaded volume was read from, not a later copy', async () => {
    const load = importer();
    const [{ dataID }] = load([
      localSlice('a', 0, 'a original'),
      localSlice('b', 1, 'b original'),
    ]).loadables;
    await untilLoaded(dataID);

    const copy = load([localSlice('a', 0, 'a other pixels')]);

    expect(copy.loadables.map((loadable) => loadable.dataID)).toEqual([dataID]);
    expect((await savedContents()).sort()).toEqual([
      'a original',
      'b original',
    ]);
  });
});

it('saves one shared archive File used by distinct restored dataset leaves', async () => {
  setActivePinia(createPinia());
  const file = new File(['zip bytes'], 'series.zip', {
    type: 'application/zip',
  });
  const store = useDatasetStore();
  store.addDataSources(
    ['a', 'b'].map((name) => ({
      dataID: name,
      dataSource: {
        type: 'archive' as const,
        path: name + '/slice.dcm',
        parent: { type: 'file' as const, file, fileType: 'application/zip' },
      },
    }))
  );
  const { zip, manifest } = await save();
  expect(manifest.datasets).toHaveLength(2);
  expect(
    manifest.dataSources.filter((source) => source.type === 'file')
  ).toHaveLength(1);
  expect(Object.keys(manifest.datasetFilePath!)).toHaveLength(1);
  expect(() => normalizeManifest(manifest, zip)).not.toThrow();
});
