import { findElement, sequenceItems, type DicomDataset } from './dicomDataset';
import { getDatasetTag, getDatasetText } from './datasetAccess';
import { Tags } from './dicomTags';
import { trimDicomPadding } from '../utils';

const NM_IMAGE_STORAGE = '1.2.840.10008.5.1.4.1.1.20';
const SLICE_VECTOR = '00540080';
const DETECTOR_INFORMATION = '00540022';

const number = (metadata: DicomDataset, tag: string) => {
  const value = getDatasetText(metadata, tag);
  return value ? Number(value) : NaN;
};

const vector = (metadata: DicomDataset, tag: string) =>
  getDatasetText(metadata, tag)
    .split('\\')
    .map((value) => Number(trimDicomPadding(value)));

const spatialPointer = (metadata: DicomDataset) => {
  const pointer = findElement(metadata, '00280009');
  if (!pointer) return true;
  return (
    pointer.values.kind === 'attributeTag' &&
    pointer.values.values.length === 1 &&
    pointer.values.values[0].group === 0x0054 &&
    pointer.values.values[0].element === 0x0080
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
    (tag) => !getDatasetText(metadata, tag) || number(metadata, tag) === 1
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
  ].every(
    (tag) =>
      !getDatasetText(metadata, tag) ||
      vector(metadata, tag).every((value) => value === 1)
  );

const orderedSlices = (metadata: DicomDataset, count: number) => {
  const values = getDatasetText(metadata, SLICE_VECTOR);
  if (!values) return !findElement(metadata, '00280009');
  const slices = vector(metadata, SLICE_VECTOR);
  return (
    slices.length === count &&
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
  if (!getDatasetText(metadata, '00540081'))
    return 'Unsupported NM volume without NumberOfSlices';
  return type !== 'RECON TOMO' ||
    count !== number(metadata, '00540081') ||
    !singleDimension(metadata) ||
    !singleDimensionVectors(metadata) ||
    !spatialPointer(metadata)
    ? 'Unsupported NM volume with multiple spatial/time dimensions'
    : undefined;
};

const detectorError = (metadata: DicomDataset, detectors: DicomDataset[]) =>
  number(metadata, '00540021') !== 1 || detectors.length !== 1
    ? 'Unsupported NM volume with multiple or missing detectors'
    : undefined;

function sliceError(metadata: DicomDataset, count: number) {
  if (
    !Number.isSafeInteger(count) ||
    count <= 0 ||
    !orderedSlices(metadata, count)
  )
    return 'Unsupported NM volume with unordered or missing slice indices';
  const spacing = number(metadata, Tags.SpacingBetweenSlices);
  return !getDatasetText(metadata, Tags.SpacingBetweenSlices) ||
    (Number.isFinite(spacing) && spacing !== 0)
    ? undefined
    : 'Unsupported NM volume without nonzero slice spacing';
}

/**
 * NM detector coordinates describe a volume only for a single reconstructed
 * spatial stack. Projection and gated dimensions require their own assembly.
 */
export function readNmReconstruction(
  metadata: DicomDataset
): NmReconstruction | undefined {
  if (getDatasetText(metadata, Tags.SOPClassUID) !== NM_IMAGE_STORAGE)
    return undefined;
  const imageType =
    getDatasetText(metadata, '00080008').split('\\')[2]?.trim() ?? '';
  if (imageType !== 'RECON TOMO' && imageType !== 'RECON GATED TOMO')
    return undefined;
  const count = number(metadata, Tags.NumberOfFrames);
  const detectors = sequenceItems(metadata, DETECTOR_INFORMATION);
  const error =
    dimensionError(metadata, imageType, count) ??
    detectorError(metadata, detectors) ??
    sliceError(metadata, count);
  return error
    ? { error }
    : {
        detector: detectors[0],
        count,
        sliceSpacing: getDatasetText(metadata, Tags.SpacingBetweenSlices)
          ? number(metadata, Tags.SpacingBetweenSlices)
          : undefined,
      };
}

export function getNmDetectorTag(metadata: DicomDataset, tag: string) {
  if (tag !== Tags.ImagePositionPatient && tag !== Tags.ImageOrientationPatient)
    return undefined;
  const reconstruction = readNmReconstruction(metadata);
  return reconstruction && !('error' in reconstruction)
    ? getDatasetTag(reconstruction.detector, tag)
    : undefined;
}
