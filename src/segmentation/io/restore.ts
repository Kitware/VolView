import type vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';

import type {
  PlannedMask,
  PlannedSegmentation,
} from '@/src/io/import/labelmapImports';
import { placeMask } from '@/src/segmentation/masks/storage';
import type { LabelmapBinding } from '@/src/segmentation/model';
import {
  extentContains,
  extentSize,
  fullExtent,
  type Extent3D,
} from '@/src/segmentation/geometry';
import { arrayEquals } from '@/src/utils';
import { gridOfImage, gridsCoincide } from '@/src/io/state-file/savedGrid';
import type vtkLabelMap from '@/src/vtk/LabelMap';

export type SkippedRestoreItem = {
  name: string;
  reason: string;
  /** The saved id of a parent image that did not load. */
  parentImage?: string;
};

type RestoreBindingInput = {
  segmentations: PlannedSegmentation[];
  dataIDMap: Record<string, string>;
  /**
   * What each mask's own archive entry held. A mask awaiting an input's
   * split is absent: its voxels are still inside that input.
   */
  loaded: Map<PlannedMask, vtkLabelMap>;
  label: (mask: PlannedMask) => string;
  getParentImage: (id: string) => vtkImageData | undefined;
  /**
   * Whether the session recorded the grid of the image with this saved id.
   * Sessions before 9.1.0 record none.
   */
  hasSavedGrid: (savedId: string) => boolean;
};

/**
 * The mask formats that keep origin, spacing and direction, so a mask in one
 * of them still says where its voxels were. Legacy `vtk` drops the direction.
 */
const PLACED_FORMATS = [
  'vti',
  'nrrd',
  'nii',
  'nii.gz',
  'mha',
  'hdf5',
  'iwi.cbor',
];

const keepsPlacement = (path: string) =>
  PLACED_FORMATS.some((format) => path.toLowerCase().endsWith(`.${format}`));

/**
 * Bounds that fit say nothing about which voxels a mask held: on a parent
 * that loads with the same shape on another grid they would name other
 * anatomy. A mask that kept its placement must sit on the parent's grid.
 */
const offGrid = (
  extent: Extent3D,
  labelmap: vtkLabelMap,
  parentImage: vtkImageData
) => !gridsCoincide(gridOfImage(labelmap), gridOfImage(parentImage), extent);

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1];

/**
 * Before 9.1.0, VolView put an image it could not place (an Enhanced MR or CT
 * file with per-frame positions, for one) at the origin, 1 mm apart and
 * unrotated, and its masks with it. On that grid a voxel's position is its
 * index, so a mask whose origin is the low corner of its extent holds the
 * same voxels by index as the image now loaded on its real grid.
 */
const onPlaceholderGrid = (labelmap: vtkLabelMap, extent: Extent3D) =>
  arrayEquals(labelmap.getOrigin(), [extent[0], extent[2], extent[4]]) &&
  arrayEquals(labelmap.getSpacing(), [1, 1, 1]) &&
  arrayEquals(Array.from(labelmap.getDirection()), IDENTITY);

function extentProblem(
  extent: Extent3D,
  labelmap: vtkLabelMap,
  parentImage: vtkImageData,
  checkGrid: boolean
) {
  if (!extent.every(Number.isInteger))
    return 'extent coordinates must be finite integers';
  if (!arrayEquals(extentSize(extent), labelmap.getDimensions()))
    return 'extent does not match the loaded mask dimensions';
  if (!extentContains(fullExtent(parentImage.getDimensions()), extent))
    return 'extent leaves the parent image';
  if (checkGrid && offGrid(extent, labelmap, parentImage))
    return "its image's size, position or orientation changed since it was saved";
  return undefined;
}

/**
 * Places each loaded mask on its parent's grid at the bounds its binding
 * claims, refusing bounds the labelmap or the image does not support. Nothing
 * is shared: a mask that fails validation leaves every other mask alone,
 * because each one was read into a buffer of its own.
 */
export function prepareRestoreBindings(input: RestoreBindingInput) {
  const {
    segmentations,
    dataIDMap,
    loaded,
    label,
    getParentImage,
    hasSavedGrid,
  } = input;
  const acceptedBindings = new WeakMap<PlannedMask, LabelmapBinding>();
  const skipped: SkippedRestoreItem[] = [];

  const place = (
    wireMask: PlannedMask,
    parentImage: vtkImageData | undefined,
    savedParent: string
  ) => {
    const wireBinding = wireMask.labelmap;
    const labelmap = loaded.get(wireMask);
    if (!wireBinding || !labelmap) return;

    const { source } = wireBinding;
    const reject = (reason: string, parent?: string) =>
      skipped.push({ name: label(wireMask), reason, parentImage: parent });

    if (!parentImage) {
      reject('parent image data is unavailable', savedParent);
      return;
    }

    const extent = [...wireBinding.extent] as Extent3D;
    // A session that recorded no grid for the image predates 9.1.0, where a
    // mask on the placeholder grid is placed by index. Its extent must still
    // fit the image, which extentProblem checks either way.
    const placeholder =
      !hasSavedGrid(savedParent) && onPlaceholderGrid(labelmap, extent);
    const problem = extentProblem(
      extent,
      labelmap,
      parentImage,
      keepsPlacement(wireBinding.path) && !placeholder
    );
    if (problem) {
      reject(problem);
      return;
    }

    placeMask(labelmap, parentImage, extent);
    acceptedBindings.set(wireMask, {
      image: labelmap,
      extent,
      ...(source ? { source } : {}),
    });
  };

  segmentations.forEach((wire) => {
    const parentImageId = dataIDMap[wire.parentImage];
    // A parent the restore never mapped is as unavailable as one whose data
    // did not load, and reports the same way rather than dropping its masks in
    // silence: losing masks must read differently from having none.
    const parentImage =
      parentImageId === undefined ? undefined : getParentImage(parentImageId);
    wire.masks.forEach((wireMask) =>
      place(wireMask, parentImage, wire.parentImage)
    );
  });

  return { acceptedBindings, skipped };
}
