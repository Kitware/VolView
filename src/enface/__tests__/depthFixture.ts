import type vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import { measureOccupiedDepth } from '@/src/segmentation/measurements/occupiedDepth';

/** Occupied depth in microns of a mask filling `image`, slab 0..1 along axis 1. */
export function fullMaskDepthMicrons(image: vtkImageData) {
  const dimensions = image.getDimensions();
  const extent = dimensions.flatMap((n) => [0, n - 1]);
  const voxels = dimensions.reduce((count, n) => count * n, 1);
  const { counts } = measureOccupiedDepth({
    dimensions,
    axis: 1,
    first: 0,
    last: 1,
    mask: { dimensions, extent, values: new Uint8Array(voxels).fill(1) },
  });
  return Array.from(counts, (count) => count * image.getSpacing()[1] * 1000);
}
