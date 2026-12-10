import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import {
  findRegridded,
  recordImageGrids,
} from '@/src/io/state-file/imageGrids';
import type { Manifest } from '@/src/io/state-file/schema';
import { useImageCacheStore } from '@/src/store/image-cache';
import { cleanupCachedImages } from '@/tests/unit/imageCacheCleanup';
import { datasetFromTags } from '@/tests/dicomDataset';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import {
  readGeometryFacts,
  sliceNormalOf,
} from '@/src/dicom/core/collections/instanceFacts';
import {
  makeImage,
  type ImageOptions,
} from '@/src/segmentation/__tests__/segmentMaskFixtures';

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1];

const manifestOf = (datasets: Manifest['datasets']): Manifest => ({
  version: '9.1.0',
  dataSources: [],
  datasets,
});

function cacheImage(id: string, options: ImageOptions = {}) {
  useImageCacheStore().addVTKImageData(
    makeImage({ dimensions: [4, 4, 3], ...options }),
    id,
    { id }
  );
}

/** The manifest of these datasets, with the grids a save records. */
function recorded(datasets: Manifest['datasets']) {
  const stateFile = { manifest: manifestOf(datasets) } as Parameters<
    typeof recordImageGrids
  >[0];
  recordImageGrids(stateFile);
  return stateFile.manifest;
}

const GRID = {
  dimensions: [4, 4, 3],
  origin: [0, 0, 0],
  spacing: [1, 1, 1],
  direction: IDENTITY,
};

describe('image grids in a session', () => {
  beforeEach(() => setActivePinia(createPinia()));
  afterEach(() => cleanupCachedImages([]));

  it('records the grid of each dataset that has an image', () => {
    cacheImage('image', { origin: [5, 6, 7] });
    expect(
      recorded([
        { id: 'image', dataSourceId: 1 },
        { id: 'model', dataSourceId: 2 },
      ]).datasets
    ).toEqual([
      {
        id: 'image',
        dataSourceId: 1,
        grid: { ...GRID, origin: [5, 6, 7] },
      },
      { id: 'model', dataSourceId: 2 },
    ]);
  });

  it('records no grid for an image no restore could check', () => {
    cacheImage('flat');
    useImageCacheStore().getVtkImageData('flat')!.setSpacing([1, 0, 1]);
    expect(recorded([{ id: 'flat', dataSourceId: 1 }]).datasets).toEqual([
      { id: 'flat', dataSourceId: 1 },
    ]);
  });

  it('names an image that is not on the grid its session recorded', () => {
    cacheImage('same');
    cacheImage('moved', { origin: [0, 0, 1] });
    const manifest = manifestOf([
      { id: 'saved-same', dataSourceId: 1, grid: GRID },
      { id: 'saved-moved', dataSourceId: 2, grid: GRID },
    ]);
    expect(
      findRegridded(manifest, { 'saved-same': 'same', 'saved-moved': 'moved' })
    ).toEqual({
      'saved-moved':
        'its size, position or orientation changed since the session was saved',
    });
  });

  it('does not check an image whose session recorded no grid', () => {
    cacheImage('moved', { origin: [0, 0, 1] });
    const manifest = manifestOf([{ id: 'saved', dataSourceId: 1 }]);
    expect(findRegridded(manifest, { saved: 'moved' })).toEqual({});
  });

  it('leaves out datasets the restore does not map', () => {
    cacheImage('image', { origin: [0, 0, 1] });
    const manifest = manifestOf([{ id: 'saved', dataSourceId: 1, grid: GRID }]);
    expect(findRegridded(manifest, {})).toEqual({});
  });

  // Cosines of a double-oblique plane printed to four decimals leave its row
  // and column a little off square.
  it('finds an unchanged image with axes slightly off square on its grid', () => {
    const { orientation } = readGeometryFacts(
      datasetFromTags([
        [
          Tags.ImageOrientationPatient,
          '0.9925\\0.1219\\0.0000\\-0.1187\\0.9671\\0.2250',
        ],
      ])
    );
    cacheImage('image', {
      dimensions: [512, 512, 2],
      origin: [-100, -100, 50],
      spacing: [0.5, 0.5, 1],
      direction: [...orientation!, ...sliceNormalOf(orientation)!],
    });
    const manifest = JSON.parse(
      JSON.stringify(recorded([{ id: 'image', dataSourceId: 1 }]))
    );
    expect(findRegridded(manifest, { image: 'image' })).toEqual({});
  });
});
