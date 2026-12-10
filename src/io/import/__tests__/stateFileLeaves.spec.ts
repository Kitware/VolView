import { describe, expect, it } from 'vitest';

import {
  findStateFileLeaves,
  type DataSource,
} from '@/src/io/import/dataSource';
import {
  buildStateIDToStoreID,
  findClipsSavedAsVolumes,
  findLoadedElsewhere,
} from '@/src/io/import/importDataSources';
import { asLoadableResult, type LoadableResult } from '@/src/io/import/common';
import type { Manifest } from '@/src/io/state-file/schema';

// ---------------------------------------------------------------------------
// Multi-file DICOM ephemeral open: the backend's
// ephemeral compose emits ONE dataset per canonical FILE, but the client
// merges all N files into ONE volume. The restore-time stateID -> storeID map
// must cover EVERY per-file dataset id with the merged volume's store id —
// mapping only sources[0]'s leaf leaves N-1 datasets "unresolved" (a spurious
// missing-content warning on every fresh open) and makes segment-group parent
// binding a race on which file sorts first.
// ---------------------------------------------------------------------------

const uriLeaf = (uri: string, stateID: string): DataSource => ({
  type: 'uri',
  uri,
  name: uri,
  stateFileLeaf: { stateID },
});

// A merged DICOM volume's dataSource: a fresh collection over the instance
// sources, each instance parented by its own per-file uri leaf.
const mergedDicomSource = (stateIDs: string[]): DataSource => ({
  type: 'collection',
  sources: stateIDs.map((stateID, i) => ({
    type: 'dicom',
    instance: {} as never,
    parent: uriLeaf(`https://girder.example/file/${i}`, stateID),
  })),
});

const loadedDicom = (dataID: string, stateIDs: string[]) =>
  asLoadableResult(dataID, mergedDicomSource(stateIDs), 'image');

describe('findStateFileLeaves', () => {
  it('walks the parent chain of a plain source', () => {
    const source: DataSource = {
      type: 'file',
      file: new File([], 'a.nrrd'),
      fileType: 'application/octet-stream',
      parent: uriLeaf('https://girder.example/file/9', 'ds-a'),
    };
    expect(findStateFileLeaves(source)).toEqual([{ stateID: 'ds-a' }]);
  });

  it('collects EVERY member leaf of a merged collection', () => {
    const source = mergedDicomSource(['ds-f1', 'ds-f2', 'ds-f3']);
    expect(findStateFileLeaves(source)).toEqual([
      { stateID: 'ds-f1' },
      { stateID: 'ds-f2' },
      { stateID: 'ds-f3' },
    ]);
  });

  it('a leaf on the source itself wins over member recursion', () => {
    const source: DataSource = {
      ...mergedDicomSource(['ds-f1']),
      stateFileLeaf: { stateID: 'ds-self' },
    };
    expect(findStateFileLeaves(source)).toEqual([{ stateID: 'ds-self' }]);
  });

  it('yields nothing for a source with no leaf anywhere', () => {
    expect(
      findStateFileLeaves({
        type: 'file',
        file: new File([], 'a.nrrd'),
        fileType: 'application/octet-stream',
      })
    ).toEqual([]);
  });
});

describe('buildStateIDToStoreID', () => {
  it('maps every per-file dataset id of a merged DICOM volume to the ONE store id', () => {
    const loadables: LoadableResult[] = [
      loadedDicom('store-dicom', ['ds-f1', 'ds-f2', 'ds-f3']),
      {
        type: 'data',
        dataID: 'store-seg',
        dataType: 'image',
        dataSource: {
          type: 'file',
          file: new File([], 'seg.nrrd'),
          fileType: 'application/octet-stream',
          parent: uriLeaf('https://girder.example/file/seg', 'leaf:4'),
        },
      },
    ];

    expect(buildStateIDToStoreID(loadables)).toEqual({
      'ds-f1': 'store-dicom',
      'ds-f2': 'store-dicom',
      'ds-f3': 'store-dicom',
      'leaf:4': 'store-seg',
    });
  });

  it('leaves a dataset unmapped when its leaves load as several volumes', () => {
    // A series saved as one dataset that a later build splits into several
    // volumes (overlapping acquisitions) has no single owner for its saved
    // state. Binding to either volume would attach annotations to an
    // arbitrary sub-volume, so the dataset must go unresolved instead.
    const loadables = [
      loadedDicom('store-acq1', ['ds-split', 'ds-split']),
      loadedDicom('store-acq2', ['ds-split']),
      loadedDicom('store-whole', ['ds-whole']),
    ];

    expect(buildStateIDToStoreID(loadables)).toEqual({
      'ds-whole': 'store-whole',
    });
  });

  it('says how a split or enclosed dataset loaded, split first', () => {
    const loadables = [
      loadedDicom('store-acq1', ['ds-split']),
      loadedDicom('store-acq2', ['ds-split']),
      loadedDicom('store-whole', ['ds-whole', 'ds-inside']),
    ];

    const loadedElsewhere = findLoadedElsewhere(
      loadables,
      new Set(['ds-inside', 'ds-split'])
    );

    expect(loadedElsewhere).toEqual({
      'ds-split': 'loaded as 2 volumes',
      'ds-inside': 'loaded inside a larger volume',
    });
    expect(buildStateIDToStoreID(loadables, loadedElsewhere)).toEqual({
      'ds-whole': 'store-whole',
    });
  });
});

describe('findClipsSavedAsVolumes', () => {
  const AXIAL = {
    planeOrigin: [0, 0, 0] as [number, number, number],
    planeNormal: [0, 0, 1] as [number, number, number],
  };
  const shape = (imageID: string, more: object = {}) => ({
    id: undefined,
    imageID,
    frameOfReference: AXIAL,
    slice: 1,
    firstPoint: [0, 0, 0] as [number, number, number],
    secondPoint: [1, 1, 0] as [number, number, number],
    ...more,
  });
  const manifest = (more: Partial<Manifest>): Manifest => ({
    version: '9.0.0',
    dataSources: [],
    datasets: ['ds-clip', 'ds-volume'].map((id, dataSourceId) => ({
      id,
      dataSourceId,
    })),
    ...more,
  });
  const loadables = [
    loadedDicom('store-clip', ['ds-clip']),
    loadedDicom('store-volume', ['ds-volume']),
  ];
  const isClip = (storeID: string) => storeID === 'store-clip';
  const find = (saved: Partial<Manifest>) =>
    findClipsSavedAsVolumes([manifest(saved)], loadables, isClip);

  it('names a clip that holds a shape drawn on a slice', () => {
    const saved = find({
      tools: { rulers: { tools: [shape('ds-clip'), shape('ds-volume')] } },
    });

    expect(saved).toEqual({ 'ds-clip': 'loaded as a clip' });
    expect(buildStateIDToStoreID(loadables, saved)).toEqual({
      'ds-volume': 'store-volume',
    });
  });

  it('names a clip that holds a labelmap', () => {
    const segment = {
      id: 's1',
      name: 'Segment 1',
      color: [255, 0, 0, 255] as [number, number, number, number],
      visible: true,
      locked: false,
    };
    expect(
      find({
        imageSegments: [
          {
            imageId: 'ds-clip',
            segments: [{ ...segment, labelmap: { path: 'mask.vti' } as never }],
          },
        ],
      })
    ).toEqual({ 'ds-clip': 'loaded as a clip' });
    expect(
      find({
        segmentationArtifacts: [
          { id: 'a1', parentImage: 'ds-clip', name: 'mask', path: 'm.vti' },
        ],
      })
    ).toEqual({ 'ds-clip': 'loaded as a clip' });
    expect(
      find({ imageSegments: [{ imageId: 'ds-clip', segments: [segment] }] })
    ).toEqual({});
  });

  it("keeps a clip whose shapes name their frames or a result's", () => {
    expect(
      find({
        tools: {
          rectangles: { tools: [shape('ds-clip', { frame: 2 })] },
          polygons: {
            tools: [
              {
                ...shape('ds-clip'),
                points: [],
                source: { jobId: 'job', resultId: 'result' } as never,
              },
            ],
          },
        },
      })
    ).toEqual({});
  });
});
