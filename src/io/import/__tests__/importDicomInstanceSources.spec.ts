import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import {
  buildStateIDToStoreID,
  findLoadedElsewhere,
  importDicomInstanceSources,
} from '@/src/io/import/importDataSources';
import type {
  DataSource,
  DicomInstanceSource,
} from '@/src/io/import/dataSource';
import { useDatasetStore } from '@/src/store/datasets';
import {
  acquisition,
  ALLOCATION_FAILURE,
  imageFactory,
  OTHER_SERIES_UID,
  sliceFor,
  sopOf,
  sopsOfDataset,
  sourceFor,
  splitting,
  storeImporter,
  temporalPhases,
  unallocatableFor,
} from '@/src/store/__tests__/dicomImportFixtures';

beforeEach(() => setActivePinia(createPinia()));

/** A source tied to a saved dataset, as a session restore supplies it. */
const restored = (instance: Instance, stateID: string) => ({
  ...sourceFor(instance),
  stateFileLeaf: { stateID },
});

/** A member of the volume a restored session saved as `stateID`. */
const savedMember = (instance: Instance, stateID: string) => ({
  ...sourceFor(instance),
  stateFileLeaf: { stateID, savedVolume: true as const },
});

const idsOf = (loadables: { dataID: string }[]) =>
  loadables.map(({ dataID }) => dataID);

type Published = ReturnType<typeof importDicomInstanceSources>['published'];

/** Keeps each dataset an import publishes, by id, as the dataset store would. */
const recordDatasets = () => {
  const saved: Record<string, DataSource> = {};
  const record = (published: Published) =>
    published.forEach(({ dataID, dataSource }) => {
      saved[dataID] = dataSource;
    });
  return { saved, record };
};
type Recorder = ReturnType<typeof recordDatasets>['record'];

const savedSops = (saved: Record<string, DataSource>) =>
  Object.fromEntries(
    Object.entries(saved).map(([id, source]) => [id, sopsOfDataset(source)])
  );

describe('importDicomInstanceSources with a given commit', () => {
  const sources = (...sops: string[]) =>
    sops.map((sop) => sourceFor(sliceFor({ sop })));
  /** A commit whose images read every member they hold, `batch` being the copies this import brought. */
  const committed =
    (volumes: Record<string, Instance[]>) => (batch: Instance[]) => ({
      volumes,
      supplied: Object.fromEntries(
        Object.entries(volumes).map(([id, members]) => [
          id,
          members.filter((member) => batch.includes(member)),
        ])
      ),
      failures: [],
      enclosedSavedVolumes: [],
    });

  it('keeps the order the store lists volumes in', () => {
    const [a, b] = sources('a', 'b');
    const { loadables } = importDicomInstanceSources(
      [a, b],
      committed({ b: [b.instance], a: [a.instance] })
    );
    expect(idsOf(loadables)).toEqual(['b', 'a']);
  });

  it('maps only leaves supplied by this restore while publishing full membership', () => {
    const previous = restored(sliceFor({ sop: 'previous' }), '1');
    importDicomInstanceSources([previous], (instances) =>
      committed({ existing: instances })(instances)
    );
    const current = restored(sliceFor({ sop: 'current' }), '2');
    const other = restored(sliceFor({ sop: 'other' }), '1');
    const { loadables, published } = importDicomInstanceSources(
      [current, other],
      committed({
        existing: [previous.instance, current.instance],
        other: [other.instance],
      })
    );
    expect(buildStateIDToStoreID(loadables)).toEqual({
      1: 'other',
      2: 'existing',
    });
    expect(
      published.map(({ dataID, dataSource }) => [
        dataID,
        sopsOfDataset(dataSource),
      ])
    ).toEqual([
      ['existing', ['previous', 'current']],
      ['other', ['other']],
    ]);
  });
});

describe('importDicomInstanceSources through the DICOM store', () => {
  const loadSources = (sources: DicomInstanceSource[], record?: Recorder) => {
    const result = storeImporter(imageFactory(), { publish: false })(sources);
    record?.(result.published);
    return result;
  };
  const load = (instances: Instance[], record?: Recorder) =>
    loadSources(instances.map(sourceFor), record);

  const failedSops = ({ failures }: ReturnType<typeof load>) =>
    failures.map(({ error, sources }) => [
      error.message,
      sources.map(({ instance }) => sopOf(instance)),
    ]);

  it('blames each rejected series on its own sources', () => {
    const result = load([
      unallocatableFor({ sop: 'first' }),
      unallocatableFor({ sop: 'second', series: OTHER_SERIES_UID }),
    ]);

    expect(result.loadables).toEqual([]);
    expect(failedSops(result)).toEqual([
      [expect.stringMatching(ALLOCATION_FAILURE), ['first']],
      [expect.stringMatching(ALLOCATION_FAILURE), ['second']],
    ]);
  });

  it('blames every source of a series whose collection fails', () => {
    const result = load([
      sliceFor({ sop: 'a', z: 0 }),
      unallocatableFor({ sop: 'scout' }),
      sliceFor({ sop: 'b', z: 1 }),
    ]);

    expect(failedSops(result)).toEqual([
      [expect.stringMatching(ALLOCATION_FAILURE), ['a', 'scout', 'b']],
    ]);
    expect(result.loadables).toEqual([]);
  });

  it('reports what a committed series landed beside the one that failed', () => {
    const { zero, one, two, three } = splitting();
    const { saved, record } = recordDatasets();
    const [keptId] = idsOf(load([one, three], record).loadables);

    const result = load(
      [zero, two, unallocatableFor({ sop: 'other', series: OTHER_SERIES_UID })],
      record
    );

    // A committed series must not be reported as loaded and failed at once.
    expect(failedSops(result)).toEqual([
      [expect.stringMatching(ALLOCATION_FAILURE), ['other']],
    ]);
    const ids = idsOf(result.loadables);
    expect(ids).toHaveLength(2);
    expect(ids).not.toContain(keptId);
    expect(savedSops(saved)[keptId]).toEqual(['sop-1', 'sop-3']);
    expect(Object.values(savedSops(saved)).sort()).toEqual([
      ['sop-0'],
      ['sop-1', 'sop-3'],
      ['sop-2'],
    ]);
  });

  it('returns the parts of a split series in numeric order', () => {
    const phases = temporalPhases(12);

    const { loadables } = load(phases.flat());

    expect(
      loadables.map(({ dataSource }) => sopsOfDataset(dataSource)[0])
    ).toEqual(phases.map(([first]) => sopOf(first)));
  });

  it('grows a volume after the user removed its sibling', () => {
    const { loadables } = load([
      sliceFor({ sop: 'scout', rows: '8' }),
      sliceFor({ sop: 'a', z: 0 }),
      sliceFor({ sop: 'b', z: 1 }),
    ]);
    const idOf = (sops: string[]) =>
      loadables.find(
        ({ dataSource }) => sopsOfDataset(dataSource).join() === sops.join()
      )!.dataID;
    const id = idOf(['a', 'b']);

    useDatasetStore().remove(idOf(['scout']));
    const { saved, record } = recordDatasets();
    load([sliceFor({ sop: 'c', z: 2 })], record);

    expect(savedSops(saved)).toEqual({ [id]: ['a', 'b', 'c'] });
  });

  it('repartitions saved provenance when a later import splits the series', () => {
    const { saved, record } = recordDatasets();
    const first = acquisition('1', [0, 2.5, 5]);
    const second = acquisition('2', [0.75, 3.25, 5.75]);

    const [firstId] = idsOf(load(first, record).loadables);
    // The first pass is relabeled, which is not a volume this import loaded.
    const [secondId, ...others] = idsOf(load(second, record).loadables);

    expect(others).toEqual([]);
    expect(secondId).not.toBe(firstId);
    // Each dataset saves exactly its own pass, so a restore replans them the
    // same way and binds saved state to the right volume.
    expect(sopsOfDataset(saved[firstId])).toEqual(first.map(sopOf));
    expect(sopsOfDataset(saved[secondId])).toEqual(second.map(sopOf));
  });

  // Without the first pass's last slice the passes no longer overlap, so a
  // fresh plan makes them one volume.
  const passes = () => ({
    first: acquisition('1', [0, 2.5]),
    second: acquisition('2', [4, 6.5, 9]),
  });

  it('restores each saved volume as its own volume', () => {
    const { first, second } = passes();
    const { loadables } = loadSources([
      ...first.map((instance) => savedMember(instance, 'pass-1')),
      ...second.map((instance) => savedMember(instance, 'pass-2')),
    ]);

    const restoredAs = buildStateIDToStoreID(loadables);
    const sopsOf = (stateID: string) =>
      sopsOfDataset(
        loadables.find(({ dataID }) => dataID === restoredAs[stateID])
          ?.dataSource
      );
    expect(sopsOf('pass-1')).toEqual(first.map(sopOf));
    expect(sopsOf('pass-2')).toEqual(second.map(sopOf));
  });

  const slices = (zs: number[]) => zs.map((z) => sliceFor({ sop: `s${z}`, z }));

  /** Loads slices of a series, then restores a session that saved `saved` as one volume. */
  const restoreOver = (loaded: number[], saved: number[]) => {
    const [loadedId] = idsOf(load(slices(loaded)).loadables);
    const { loadables, enclosed } = loadSources(
      slices(saved).map((instance) => savedMember(instance, 'vol'))
    );
    return { loadedId, loadables, enclosed };
  };

  it('grows a loaded volume into the saved volume that holds it', () => {
    const { loadedId, loadables } = restoreOver([0, 1], [0, 1, 2, 3]);

    expect(buildStateIDToStoreID(loadables)).toEqual({ vol: loadedId });
    expect(
      loadables.map(({ dataID, dataSource }) => [
        dataID,
        sopsOfDataset(dataSource),
      ])
    ).toEqual([[loadedId, ['s0', 's1', 's2', 's3']]]);
  });

  it.each([
    { side: 'before', loaded: [0, 1], saved: [1, 2, 3] },
    { side: 'after', loaded: [2, 3], saved: [0, 1, 2] },
  ])(
    'keeps apart a loaded volume that reaches $side the saved volume holding part of it',
    ({ loaded, saved }) => {
      const { loadedId, loadables } = restoreOver(loaded, saved);

      expect(findLoadedElsewhere(loadables, new Set())).toEqual({
        vol: 'loaded as 2 volumes',
      });
      expect(idsOf(loadables)).toHaveLength(2);
      expect(idsOf(loadables)).toContain(loadedId);
    }
  );

  it('leaves unbound a saved volume that loads inside a larger volume', () => {
    const { loadedId, loadables, enclosed } = restoreOver([0, 1, 2, 3], [1, 2]);

    expect(idsOf(loadables)).toEqual([loadedId]);
    expect(enclosed).toEqual(new Set(['vol']));
    expect(
      buildStateIDToStoreID(loadables, findLoadedElsewhere(loadables, enclosed))
    ).toEqual({});
  });

  it('leaves unbound each saved volume of a series a larger volume holds', () => {
    const [loadedId] = idsOf(load(slices([0, 1, 2, 3])).loadables);
    const { loadables, enclosed } = loadSources([
      ...slices([0, 1]).map((instance) => savedMember(instance, 'a')),
      ...slices([2, 3]).map((instance) => savedMember(instance, 'b')),
    ]);

    expect(idsOf(loadables)).toEqual([loadedId]);
    expect(enclosed).toEqual(new Set(['a', 'b']));
    expect(
      buildStateIDToStoreID(loadables, findLoadedElsewhere(loadables, enclosed))
    ).toEqual({});
  });

  it('binds a saved volume restored over the same loaded volume', () => {
    const { loadedId, loadables, enclosed } = restoreOver(
      [0, 1, 2, 3],
      [0, 1, 2, 3]
    );

    expect(enclosed).toEqual(new Set());
    expect(
      buildStateIDToStoreID(loadables, findLoadedElsewhere(loadables, enclosed))
    ).toEqual({
      vol: loadedId,
    });
  });

  it('binds every per-file dataset to the one volume its files make', () => {
    const { first, second } = passes();
    const stateIDs = [...first, ...second].map((_, index) => `file-${index}`);

    const { loadables } = loadSources(
      [...first, ...second].map((instance, index) =>
        restored(instance, stateIDs[index])
      )
    );

    const [mergedId] = idsOf(loadables);
    expect(buildStateIDToStoreID(loadables)).toEqual(
      Object.fromEntries(stateIDs.map((stateID) => [stateID, mergedId]))
    );
  });
});
