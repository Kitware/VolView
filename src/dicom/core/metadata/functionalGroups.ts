import { sequenceItems, type DicomDataset } from './dicomDataset';
import { getDatasetTag } from './datasetAccess';
import { Tags } from './dicomTags';
import { numberOr } from '../utils';
import { getNmDetectorTag } from './nmReconstruction';

export const SHARED_GROUPS = '52009229';
const PER_FRAME_GROUPS = '52009230';

const PIXEL_MEASURES = '00289110';
const PIXEL_VALUE_TRANSFORMATION = '00289145';
const FRAME_VOI_LUT = '00289132';

const IMAGE_MACROS = new Map([
  [Tags.SliceThickness, PIXEL_MEASURES],
  [Tags.SpacingBetweenSlices, PIXEL_MEASURES],
  [Tags.PixelSpacing, PIXEL_MEASURES],
  [Tags.ImagePositionPatient, '00209113'], // Plane Position (Patient)
  [Tags.ImageOrientationPatient, '00209116'], // Plane Orientation (Patient)
  [Tags.RescaleIntercept, PIXEL_VALUE_TRANSFORMATION],
  [Tags.RescaleSlope, PIXEL_VALUE_TRANSFORMATION],
  [Tags.WindowLevel, FRAME_VOI_LUT],
  [Tags.WindowWidth, FRAME_VOI_LUT],
  [Tags.VOILUTFunction, FRAME_VOI_LUT],
]);

// A value that is only padding declares nothing, so the next source applies.
function macroValue(
  group: DicomDataset | undefined,
  macro: string,
  tag: string
) {
  const value = group
    ? getDatasetTag(sequenceItems(group, macro)[0], tag)
    : undefined;
  return value !== undefined && value !== '' ? value : undefined;
}

/**
 * Image attributes have specific Functional Group paths. Unrelated nested
 * sequences, including referenced images, never supply the image's own tags.
 */
export function getFrameTag(
  dataset: DicomDataset | undefined,
  tag: string,
  frameIndex = 0
) {
  if (!dataset) return undefined;
  const macro = IMAGE_MACROS.get(tag);
  if (!macro) return getDatasetTag(dataset, tag);
  const perFrame = sequenceItems(dataset, PER_FRAME_GROUPS)[frameIndex];
  const shared = sequenceItems(dataset, SHARED_GROUPS)[0];
  return (
    macroValue(perFrame, macro, tag) ??
    macroValue(shared, macro, tag) ??
    getNmDetectorTag(dataset, tag) ??
    getDatasetTag(dataset, tag)
  );
}

/** The frame's tag text, its padding already stripped; empty when absent. */
export const getFrameText = (
  dataset: DicomDataset | undefined,
  tag: string,
  frameIndex = 0
) => getFrameTag(dataset, tag, frameIndex) ?? '';

/** The frame's tag number, `fallback` when absent or not a finite number. */
export const frameNumber = (
  dataset: DicomDataset | undefined,
  tag: string,
  frameIndex = 0,
  fallback = NaN
) => numberOr(getFrameTag(dataset, tag, frameIndex), fallback);

export const perFrameGroups = (dataset: DicomDataset) =>
  sequenceItems(dataset, PER_FRAME_GROUPS);
