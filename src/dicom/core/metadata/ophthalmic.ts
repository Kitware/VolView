import { getDatasetModality, getDatasetText } from './datasetAccess';
import { type DicomDataset } from './dicomDataset';
import { Tags } from './dicomTags';

export const OPHTHALMIC_TOMOGRAPHY_SOP = '1.2.840.10008.5.1.4.1.1.77.1.5.4';
export const OPHTHALMIC_BSCAN_ANALYSIS_SOP = '1.2.840.10008.5.1.4.1.1.77.1.5.8';
export const OPHTHALMIC_EN_FACE_SOP = '1.2.840.10008.5.1.4.1.1.77.1.5.7';

/** Whether the instance holds OCT B-scans; an en face image does not. */
export function isOctTomography(dataset: DicomDataset) {
  const sop = getDatasetText(dataset, Tags.SOPClassUID);
  if (sop === OPHTHALMIC_EN_FACE_SOP) return false;
  return (
    sop === OPHTHALMIC_TOMOGRAPHY_SOP ||
    sop === OPHTHALMIC_BSCAN_ANALYSIS_SOP ||
    getDatasetModality(dataset) === 'OPT'
  );
}
