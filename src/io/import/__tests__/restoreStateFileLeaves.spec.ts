import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import JSZip from 'jszip';
import { extractArchiveMember } from '@/src/io/import/processors/extractArchive';
import { archivePathKey } from '@/src/io/zip';
import { restoreStateFile } from '@/src/io/import/processors/restoreStateFile';
import { buildStateIDToStoreID } from '@/src/io/import/importDataSources';
import {
  asLoadableResult,
  type ImportContext,
  type IntermediateResult,
  type StateFileSetupResult,
} from '@/src/io/import/common';
import {
  findStateFileLeaves,
  leafStateId,
  type DataSource,
} from '@/src/io/import/dataSource';
import { readSessionSetup } from '@/src/io/import/__tests__/restoreProcessorFixtures';
import { MANIFEST_VERSION } from '@/src/io/state-file/serialize';
import type { Manifest } from '@/src/io/state-file/schema';
import { useDatasetStore } from '@/src/store/datasets';

// ---------------------------------------------------------------------------
// Leaf preparation for composed manifests: a composed
// manifest's `datasets` covers base images only, so a segmentation artifact
// wired to an artifact uri entry via `dataSourceId` (no archive `path`) must
// get a synthesized dataset leaf; otherwise its dataIDMap key never
// materializes and restore hangs on the artifact forever. Unreferenced uri
// entries and path-carrying artifacts synthesize nothing.
// ---------------------------------------------------------------------------

const BASE_URI = 'volview-backend:base/ct-chest-001';
const ARTIFACT_URI = 'volview-backend:artifact/tumor-seg/v2';
const UNREFERENCED_URI = 'volview-backend:artifact/unreferenced/v1';

const segmentationArtifact = (extras: Record<string, unknown>) => ({
  id: 'sg-tumor',
  name: 'Tumor',
  parentImage: 'ds-ct',
  ...extras,
});

const composedManifest = (extras: Record<string, unknown>) => ({
  version: MANIFEST_VERSION,
  dataSources: [
    { id: 1, type: 'uri', uri: BASE_URI, name: 'CT Chest' },
    { id: 3, type: 'uri', uri: ARTIFACT_URI, name: 'Tumor.seg.nrrd' },
    { id: 9, type: 'uri', uri: UNREFERENCED_URI, name: 'unreferenced.nrrd' },
  ],
  datasets: [{ id: 'ds-ct', dataSourceId: 1 }],
  segmentationArtifacts: [segmentationArtifact(extras)],
});

type UriLeaf = {
  type: 'uri';
  uri: string;
  stateFileLeaf?: { stateID: string };
};

describe('prepareLeafDataSources: composed-manifest artifacts', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('synthesizes a leaf for the artifact a dataSourceId-only entry references', async () => {
    const { dataSources } = await readSessionSetup(
      composedManifest({ dataSourceId: 3 })
    );
    const leaves = dataSources as UriLeaf[];

    const artifact = leaves.find((leaf) => leaf.uri === ARTIFACT_URI);
    expect(artifact).toBeDefined();
    // Keyed in the synthesized-leaf namespace so the segmentation store's
    // deserialize finds it via dataIDMap[leafStateId(3)] and it can never
    // collide with a scene-recorded dataset id.
    expect(artifact!.stateFileLeaf).toEqual({ stateID: leafStateId(3) });

    // The base dataset leaf is untouched.
    const base = leaves.find((leaf) => leaf.uri === BASE_URI);
    expect(base!.stateFileLeaf).toEqual({ stateID: 'ds-ct' });

    // Unreferenced uri entries are never fetched.
    expect(leaves.some((leaf) => leaf.uri === UNREFERENCED_URI)).toBe(false);
  });

  it('synthesizes nothing for an artifact whose bytes ride in the zip under path', async () => {
    const { dataSources } = await readSessionSetup(
      composedManifest({
        dataSourceId: 3,
        path: 'segmentations/Tumor.seg.nrrd',
      })
    );
    const leaves = dataSources as UriLeaf[];

    // path wins for bytes; the artifact uri is provenance only, not a fetch.
    expect(leaves.some((leaf) => leaf.uri === ARTIFACT_URI)).toBe(false);
    expect(leaves.some((leaf) => leaf.uri === BASE_URI)).toBe(true);
  });
});

describe('prepareLeafDataSources: archive members of one uri', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  // A session saves sources by identity, so one parent object per uri keeps
  // a restored session from listing its uri once per member when saved again.
  it('hangs every member on the same uri source', async () => {
    const { dataSources } = await readSessionSetup({
      version: MANIFEST_VERSION,
      dataSources: [
        { id: 1, type: 'uri', uri: 'https://example.com/ct.zip', name: 'ct' },
        { id: 2, type: 'archive', path: 'ct/1.dcm', parent: 1 },
        { id: 3, type: 'archive', path: 'ct/2.dcm', parent: 1 },
        { id: 4, type: 'archive', path: 'ct/3.dcm', parent: 1 },
        { id: 5, type: 'collection', sources: [2, 3, 4] },
      ],
      datasets: [{ id: 'ds-ct', dataSourceId: 5 }],
    });

    const parents = dataSources.map((source) =>
      source.type === 'archive' ? source.parent : undefined
    );
    expect(parents).toHaveLength(3);
    expect(parents[0]).toMatchObject({ type: 'uri' });
    expect(new Set(parents).size).toBe(1);
  });
});

/** The one archive member extracted for a saved leaf. */
const extractedMember = async (source: DataSource, context?: ImportContext) => {
  const { dataSources } = (await extractArchiveMember(
    source,
    context
  )) as IntermediateResult;
  expect(dataSources).toHaveLength(1);
  const [member] = dataSources;
  if (member.type !== 'file') throw new Error('Expected a file');
  return member;
};

const zipBlob = (files: Record<string, string | Blob>) => {
  const zip = new JSZip();
  Object.entries(files).forEach(([path, content]) => zip.file(path, content));
  return zip.generateAsync({ type: 'blob' });
};

/** Serves `bytes` for every request until the test ends, counting requests. */
const serving = async (blob: Blob) => {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const spy = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(
      async () =>
        new Response(bytes, { headers: { 'content-type': 'application/zip' } })
    );
  onTestFinished(() => spy.mockRestore());
  return spy;
};

const archiveContext = (): ImportContext => ({
  fetchFileCache: new Map(),
  archiveCache: new Map(),
});

describe('saved archive member leaves', () => {
  beforeEach(() => setActivePinia(createPinia()));
  it.each([
    ['nested', 'series-a/slice.dcm', 'series-b/slice.dcm'],
    ['flat', 'a.dcm', 'b.dcm'],
    ['root-relative', '/a.dcm', '/b.dcm'],
    ['doubled-slash', 'd//a.dcm', 'd//b.dcm'],
  ])(
    'restores each dataset from its recorded %s member of a shared archive',
    async (_kind, pathA, pathB) => {
      const manifest = {
        version: MANIFEST_VERSION,
        dataSources: [
          { id: 1, type: 'file', fileId: 10, fileType: 'application/zip' },
          { id: 2, type: 'archive', parent: 1, path: pathA },
          { id: 3, type: 'archive', parent: 1, path: pathB },
        ],
        datasetFilePath: { '10': 'data/series.zip' },
        datasets: [
          { id: 'saved-a', dataSourceId: 2 },
          { id: 'saved-b', dataSourceId: 3 },
        ],
      };
      const file = new File(
        [
          await zipBlob({
            'manifest.json': JSON.stringify(manifest),
            'data/series.zip': await zipBlob({
              [archivePathKey(pathA)]: 'series A',
              [archivePathKey(pathB)]: 'series B',
            }),
          }),
        ],
        'session.volview.zip'
      );
      const setup = (await restoreStateFile({
        type: 'file',
        file,
        fileType: 'application/zip',
      })) as StateFileSetupResult;
      const loadables = await Promise.all(
        setup.dataSources.map(async (source, index) => {
          const member = await extractedMember(source);
          expect(await member.file.text()).toBe(
            index === 0 ? 'series A' : 'series B'
          );
          expect(findStateFileLeaves(member)).toEqual([
            { stateID: index === 0 ? 'saved-a' : 'saved-b' },
          ]);
          return asLoadableResult('loaded-' + index, member, 'image');
        })
      );
      expect(buildStateIDToStoreID(loadables)).toEqual({
        'saved-a': 'loaded-0',
        'saved-b': 'loaded-1',
      });
    }
  );

  it('keeps a member of a saved volume tied to that volume', async () => {
    const member = await extractedMember({
      type: 'archive',
      path: 'slice.dcm',
      parent: {
        type: 'file',
        file: new File([await zipBlob({ 'slice.dcm': 'slice' })], 'a.zip'),
        fileType: 'application/zip',
      },
      stateFileLeaf: { stateID: 'saved', savedVolume: true },
    });
    expect(findStateFileLeaves(member)).toEqual([
      { stateID: 'saved', savedVolume: true },
    ]);
  });

  it('restores a member of a remote nested archive and saves it the same way', async () => {
    const dataSources = [
      {
        id: 1,
        type: 'uri',
        uri: 'https://example.test/outer.zip',
        name: 'outer.zip',
        mime: 'application/zip',
      },
      { id: 2, type: 'archive', parent: 1, path: 'inner.zip' },
      { id: 3, type: 'archive', parent: 2, path: 'slice.dcm' },
    ];
    await serving(
      await zipBlob({ 'inner.zip': await zipBlob({ 'slice.dcm': 'slice' }) })
    );
    const setup = await readSessionSetup({
      version: MANIFEST_VERSION,
      dataSources,
      datasets: [{ id: 'saved', dataSourceId: 3 }],
    });
    const member = await extractedMember(
      setup.dataSources[0],
      archiveContext()
    );
    expect(await member.file.text()).toBe('slice');
    expect(findStateFileLeaves(member)).toEqual([{ stateID: 'saved' }]);

    useDatasetStore().addDataSources([
      { dataID: 'loaded', dataSource: member },
    ]);
    const manifest = {
      version: MANIFEST_VERSION,
      datasets: [],
      dataSources: [],
      datasetFilePath: {},
    } as unknown as Manifest;
    await useDatasetStore().serialize({ zip: new JSZip(), manifest });
    expect(manifest.dataSources).toEqual(dataSources);
  });
});

it('downloads a saved source archive once and reuses extracted members', async () => {
  const request = await serving(await zipBlob({ 'a.dcm': 'A', 'b.dcm': 'B' }));
  const context = archiveContext();
  const memberOf = (name: string) =>
    extractedMember(
      {
        type: 'archive',
        path: name + '.dcm',
        parent: {
          type: 'uri',
          uri: 'https://example.test/series.zip',
          name: 'series.zip',
          mime: 'application/zip',
        },
        stateFileLeaf: { stateID: name },
      },
      context
    );
  const [a, b] = await Promise.all(['a', 'b'].map(memberOf));
  const again = await memberOf('a');
  expect(request).toHaveBeenCalledOnce();
  expect(await a.file.text()).toBe('A');
  expect(await b.file.text()).toBe('B');
  expect(again.file).toBe(a.file);
  expect(findStateFileLeaves(a)).toEqual([{ stateID: 'a' }]);
  expect(findStateFileLeaves(b)).toEqual([{ stateID: 'b' }]);
});
