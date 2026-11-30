import { findElement, type DicomDataset } from './dicomDataset';
import { getDatasetTag } from './datasetAccess';
import { getNmDetectorTag } from './nmReconstruction';

export const SHARED_GROUPS = '52009229';
const PER_FRAME_GROUPS = '52009230';

const IMAGE_MACROS = new Map([
  ['00180050', '00289110'], // Pixel Measures: Slice Thickness
  ['00180088', '00289110'], // Pixel Measures: Spacing Between Slices
  ['00280030', '00289110'], // Pixel Measures: Pixel Spacing
  ['00200032', '00209113'], // Plane Position (Patient)
  ['00200037', '00209116'], // Plane Orientation (Patient)
  ['00281052', '00289145'], // Pixel Value Transformation: Intercept
  ['00281053', '00289145'], // Pixel Value Transformation: Slope
  ['00281050', '00289132'], // Frame VOI LUT: Window Center
  ['00281051', '00289132'], // Frame VOI LUT: Window Width
  ['00281056', '00289132'], // Frame VOI LUT: VOI LUT Function
]);

export function sequenceItems(dataset: DicomDataset, tag: string) {
  const values = findElement(dataset, tag)?.values;
  return values?.kind === 'sequence' ? values.items : [];
}

const macroValue = (
  group: DicomDataset | undefined,
  macro: string,
  tag: string
) => (group ? getDatasetTag(sequenceItems(group, macro)[0], tag) : undefined);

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

export const perFrameGroups = (dataset: DicomDataset) =>
  sequenceItems(dataset, PER_FRAME_GROUPS);
