import {
  ImageGrid,
  manifestDatasets,
  type Manifest,
  type StateFile,
} from '@/src/io/state-file/schema';
import { gridOfImage, gridsCoincide } from '@/src/io/state-file/savedGrid';
import { useImageCacheStore } from '@/src/store/image-cache';

const currentGrid = (storeID: string) => {
  const image = useImageCacheStore().getVtkImageData(storeID);
  return image ? gridOfImage(image) : undefined;
};

/**
 * Records the grid each image of a session is on, for a restore to verify.
 * An image whose grid no restore could use (a zero spacing, a non-finite
 * number) is saved without one and restores unchecked.
 */
export function recordImageGrids({ manifest }: StateFile) {
  manifest.datasets = manifest.datasets?.map((dataset) => {
    const grid = currentGrid(dataset.id);
    return grid && ImageGrid.safeParse(grid).success
      ? { ...dataset, grid }
      : dataset;
  });
}

/**
 * The datasets of a restored session whose image is not on the grid the
 * session recorded for it, with why. Nothing saved on them can be placed
 * where it was, so the restore names them instead. Sessions before 9.1.0
 * record no grids and are not checked.
 */
export function findRegridded(
  manifest: Manifest,
  stateIDToStoreID: Record<string, string>
): Record<string, string> {
  return Object.fromEntries(
    manifestDatasets(manifest).flatMap(({ id, grid }) => {
      const storeID = stateIDToStoreID[id];
      const current = storeID === undefined ? undefined : currentGrid(storeID);
      if (!grid || !current || gridsCoincide(grid, current)) return [];
      return [
        [
          id,
          'its size, position or orientation changed since the session was saved',
        ],
      ];
    })
  );
}
