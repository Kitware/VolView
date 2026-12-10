import { findElement, sequenceItems, type DicomDataset } from './dicomDataset';
import { datasetNumber, getDatasetTag, getDatasetText } from './datasetAccess';
import { Tags } from './dicomTags';
import { isTag } from './dicomLayout';
import { cachedBy, parseDicomNumbers } from '../utils';

const NM_IMAGE_STORAGE = '1.2.840.10008.5.1.4.1.1.20';
const SLICE_VECTOR = '00540080';
const DETECTOR_INFORMATION = '00540022';
const NUMBER_OF_SLICES = '00540081';
const IMAGE_TYPE = '00080008';

const spatialPointer = (metadata: DicomDataset) => {
  const pointer = findElement(metadata, Tags.FrameIncrementPointer);
  if (!pointer) return true;
  if (pointer.values.kind !== 'attributeTag') return false;
  const { values } = pointer.values;
  return (
    values.length === 1 &&
    isTag([0x0054, 0x0080], values[0].group, values[0].element)
  );
};

const singleDimension = (metadata: DicomDataset) =>
  [
    '00540011',
    '00540031',
    '00540051',
    '00540061',
    '00540071',
    '00540101',
  ].every(
    (tag) =>
      !getDatasetText(metadata, tag) || datasetNumber(metadata, tag) === 1
  );

const singleDimensionVectors = (metadata: DicomDataset) =>
  [
    '00540010',
    '00540020',
    '00540030',
    '00540050',
    '00540060',
    '00540070',
    '00540100',
  ].every((tag) => {
    const text = getDatasetText(metadata, tag);
    return !text || parseDicomNumbers(text)?.every((value) => value === 1);
  });

const orderedSlices = (metadata: DicomDataset, count: number) => {
  const values = getDatasetText(metadata, SLICE_VECTOR);
  if (!values) return !findElement(metadata, Tags.FrameIncrementPointer);
  const slices = parseDicomNumbers(values);
  return (
    slices?.length === count &&
    slices.every((slice, index) => slice === index + 1)
  );
};

type NmReconstruction =
  | { error: string }
  | { detector: DicomDataset; count: number; sliceSpacing?: number };

const dimensionError = (
  metadata: DicomDataset,
  type: string,
  count: number
) => {
  if (!getDatasetText(metadata, NUMBER_OF_SLICES))
    return 'Unsupported NM volume without NumberOfSlices';
  return type !== 'RECON TOMO' ||
    count !== datasetNumber(metadata, NUMBER_OF_SLICES) ||
    !singleDimension(metadata) ||
    !singleDimensionVectors(metadata) ||
    !spatialPointer(metadata)
    ? 'Unsupported NM volume with multiple spatial/time dimensions'
    : undefined;
};

const detectorError = (metadata: DicomDataset, detectors: DicomDataset[]) =>
  datasetNumber(metadata, '00540021') !== 1 || detectors.length !== 1
    ? 'Unsupported NM volume with multiple or missing detectors'
    : undefined;

function sliceError(
  metadata: DicomDataset,
  count: number,
  spacing: number | undefined
) {
  if (
    !Number.isSafeInteger(count) ||
    count <= 0 ||
    !orderedSlices(metadata, count)
  )
    return 'Unsupported NM volume with unordered or missing slice indices';
  return spacing === undefined || (Number.isFinite(spacing) && spacing !== 0)
    ? undefined
    : 'Unsupported NM volume without nonzero slice spacing';
}

/**
 * NM detector coordinates describe a volume only for a single reconstructed
 * spatial stack. Projection and gated dimensions require their own assembly.
 */
export const readNmReconstruction = cachedBy(
  (metadata: DicomDataset): NmReconstruction | undefined => {
    if (getDatasetText(metadata, Tags.SOPClassUID) !== NM_IMAGE_STORAGE)
      return undefined;
    const imageType = getDatasetText(metadata, IMAGE_TYPE).split('\\')[2] ?? '';
    if (imageType !== 'RECON TOMO' && imageType !== 'RECON GATED TOMO')
      return undefined;
    const count = datasetNumber(metadata, Tags.NumberOfFrames);
    const detectors = sequenceItems(metadata, DETECTOR_INFORMATION);
    const sliceSpacing = getDatasetText(metadata, Tags.SpacingBetweenSlices)
      ? datasetNumber(metadata, Tags.SpacingBetweenSlices)
      : undefined;
    const error =
      dimensionError(metadata, imageType, count) ??
      detectorError(metadata, detectors) ??
      sliceError(metadata, count, sliceSpacing);
    return error ? { error } : { detector: detectors[0], count, sliceSpacing };
  }
);

export function getNmDetectorTag(metadata: DicomDataset, tag: string) {
  if (tag !== Tags.ImagePositionPatient && tag !== Tags.ImageOrientationPatient)
    return undefined;
  const reconstruction = readNmReconstruction(metadata);
  return reconstruction && !('error' in reconstruction)
    ? getDatasetTag(reconstruction.detector, tag)
    : undefined;
}
