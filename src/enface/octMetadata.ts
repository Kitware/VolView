import { getDatasetText } from '@/src/dicom/core/metadata/datasetAccess';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import {
  sequenceItems,
  type DicomDataset,
} from '@/src/dicom/core/metadata/dicomDataset';
import { isOctTomography } from '@/src/dicom/core/metadata/ophthalmic';

const SCAN_PATTERN = '00221618';
const ACQUISITION_PARAMETERS = '00221640';
const RASTER_PATTERNS = ['128279', '128280'];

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
  if (!isOctTomography(dataset)) return undefined;
  if (getDatasetText(dataset, Tags.OphthalmicVolumetricPropertiesFlag) === 'NO')
    return 'This OCT is marked unsuitable for volumetric processing.';
  const pattern = scanPattern(dataset);
  if (pattern && !RASTER_PATTERNS.includes(pattern))
    return 'En face projection requires a raster or cube OCT volume. This scan pattern needs spatial reconstruction.';
  return undefined;
}
