import {
  getDatasetModality,
  getDatasetText,
} from '@/src/dicom/core/metadata/datasetAccess';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import {
  sequenceItems,
  type DicomDataset,
} from '@/src/dicom/core/metadata/dicomDataset';
import { perFrameGroups } from '@/src/dicom/core/metadata/functionalGroups';

export const OPHTHALMIC_TOMOGRAPHY_SOP = '1.2.840.10008.5.1.4.1.1.77.1.5.4';
export const OPHTHALMIC_BSCAN_ANALYSIS_SOP = '1.2.840.10008.5.1.4.1.1.77.1.5.8';
export const OPHTHALMIC_EN_FACE_SOP = '1.2.840.10008.5.1.4.1.1.77.1.5.7';

const SCAN_PATTERN = '00221618';
const ACQUISITION_PARAMETERS = '00221640';
const RASTER_PATTERNS = ['128279', '128280'];

export function isOCTDataset(dataset: DicomDataset) {
  const sop = getDatasetText(dataset, Tags.SOPClassUID);
  if (sop === OPHTHALMIC_EN_FACE_SOP) return false;
  return (
    sop === OPHTHALMIC_TOMOGRAPHY_SOP ||
    sop === OPHTHALMIC_BSCAN_ANALYSIS_SOP ||
    getDatasetModality(dataset) === 'OPT'
  );
}

function scanPattern(dataset: DicomDataset) {
  const acquisitions = sequenceItems(dataset, ACQUISITION_PARAMETERS);
  const patterns = [dataset, ...acquisitions].flatMap((item) =>
    sequenceItems(item, SCAN_PATTERN).flatMap(
      (code) => getDatasetText(code, '00080100') || []
    )
  );
  return acquisitions.length > 1 || new Set(patterns).size > 1
    ? 'multiple'
    : patterns[0];
}

/** Why an OCT instance's acquisition cannot be projected en face; undefined for any other instance. */
export function octAcquisitionReason(dataset: DicomDataset) {
  if (!isOCTDataset(dataset)) return undefined;
  if (getDatasetText(dataset, Tags.OphthalmicVolumetricPropertiesFlag) === 'NO')
    return 'This OCT is marked unsuitable for volumetric processing.';
  const pattern = scanPattern(dataset);
  if (pattern && !RASTER_PATTERNS.includes(pattern))
    return 'En face projection requires a raster or cube OCT volume. This scan pattern needs spatial reconstruction.';
  const frames = perFrameGroups(dataset).length;
  if (
    frames > 0 &&
    frames !== Number(getDatasetText(dataset, Tags.NumberOfFrames))
  )
    return 'OCT frame geometry does not match Number of Frames; spatial reconstruction is required.';
  return undefined;
}
