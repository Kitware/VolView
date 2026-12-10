import vtkDataArray from '@kitware/vtk.js/Common/Core/DataArray';
import vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import type { Vector3 } from '@kitware/vtk.js/types';
import type { mat3 } from 'gl-matrix';
import { loadedRange, type Volume } from '../core/volume/allocateVolume';
import type { VolumeUpdate } from '../core/volume/loadVolume';
import { getBufferValueRange } from '../core/volume/pixelFormat';
import { sliceToThumbnail } from './thumbnail';

// Volume rendering needs a range before the first slice decodes.
const PLACEHOLDER_RANGE = { min: 0, max: 255 };
const placeholders = new WeakSet<object>();

/** Wraps the volume's buffer in a vtkImageData; the two share memory. */
export function toVtkImageData(volume: Volume) {
  const { dimensions, components } = volume;
  const image = vtkImageData.newInstance();
  image.setDimensions([...dimensions]);
  image.setOrigin([...volume.origin] as Vector3);
  image.setSpacing([...volume.spacing]);
  image.setDirection(volume.direction as mat3);
  const scalars = vtkDataArray.newInstance({
    numberOfComponents: components,
    values: volume.data,
  });
  image.getPointData().setScalars(scalars);
  const ranges = loadedRange(volume);
  if (ranges.length === 0) {
    scalars.setRange(PLACEHOLDER_RANGE, 0);
    placeholders.add(scalars);
  }
  ranges.forEach(([min, max], component) =>
    scalars.setRange({ min, max }, component)
  );
  return image;
}

/** Widens the scalar range by decoded slices and marks the image modified once. */
export function applyVolumeUpdates(
  image: vtkImageData,
  updates: readonly VolumeUpdate[]
) {
  const scalars = image.getPointData().getScalars();
  const ranges = updates.flatMap((update) =>
    'error' in update ? [] : [update.range]
  );
  if (ranges.length === 0) return;
  ranges.forEach((range) => {
    // Slices may load faster than updates are applied, so the placeholder is
    // tracked rather than inferred from the loaded count.
    const replace = placeholders.delete(scalars);
    range.forEach(([min, max], component) => {
      const [low, high] = replace
        ? [min, max]
        : (scalars.getRange(component) as [number, number]);
      scalars.setRange(
        { min: Math.min(low, min), max: Math.max(high, max) },
        component
      );
    });
  });
  scalars.modified();
  image.modified();
}

type SliceThumbnailOptions = {
  /** MONOCHROME1: the low end of the window displays white. */
  inverted?: boolean;
  /** The values a one-component slice maps onto 0..255; its own when absent. */
  window?: readonly [number, number];
};

/**
 * The values a color slice maps onto 0..255: zero up to the most its integer
 * element type holds, as the views show color. Float samples have no fixed
 * depth, so they keep the slice's own range.
 */
function colorRange(samples: ArrayBufferView) {
  const held = getBufferValueRange(samples);
  return held && ([0, held.max] as const);
}

/**
 * An 8 bit thumbnail of one loaded slice. A color slice maps by its sample
 * depth. A one-component slice without a window is windowed to its own
 * values, so it does not depend on which other slices have been announced.
 */
export function sliceThumbnail(
  image: vtkImageData,
  slice: number,
  { inverted = false, window }: SliceThumbnailOptions = {}
) {
  const scalars = image.getPointData().getScalars();
  const components = scalars.getNumberOfComponents();
  const [width, height] = image.getDimensions();
  const samplesPerSlice = width * height * components;
  const data = scalars
    .getData()
    .subarray(slice * samplesPerSlice, (slice + 1) * samplesPerSlice);
  return sliceToThumbnail({
    data,
    width,
    height,
    components,
    range: components >= 3 ? colorRange(data) : window,
    inverted,
  });
}
