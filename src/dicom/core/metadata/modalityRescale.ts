import type { DicomDataset } from './dicomDataset';
import { getDatasetTag, getDatasetText } from './datasetAccess';
import { getFrameTag } from './functionalGroups';
import { SOP_CLASS_RT_DOSE, Tags } from './dicomTags';
import { numberOr } from '../utils';

// The SOP classes whose Pixel Value Transformation functional group is
// applied, as GDCM applies it, plus the For Processing CT classes that share
// the Enhanced CT IODs. The others' IODs keep the modality rescale at the top
// level.
const FUNCTIONAL_GROUP_RESCALE = new Set([
  '1.2.840.10008.5.1.4.1.1.2.1', // Enhanced CT
  '1.2.840.10008.5.1.4.1.1.2.4', // Enhanced CT For Processing
  '1.2.840.10008.5.1.4.1.1.2.2', // Legacy Converted Enhanced CT
  '1.2.840.10008.5.1.4.1.1.2.5', // Legacy Converted Enhanced CT For Processing
  '1.2.840.10008.5.1.4.1.1.4.1', // Enhanced MR
  '1.2.840.10008.5.1.4.1.1.4.4', // Legacy Converted Enhanced MR
  '1.2.840.10008.5.1.4.1.1.130', // Enhanced PET
  '1.2.840.10008.5.1.4.1.1.128.1', // Legacy Converted Enhanced PET
  '1.2.840.10008.5.1.4.1.1.13.1.1', // X-Ray 3D Angiographic
  '1.2.840.10008.5.1.4.1.1.13.1.2', // X-Ray 3D Craniofacial
  '1.2.840.10008.5.1.4.1.1.13.1.3', // Breast Tomosynthesis
  '1.2.840.10008.5.1.4.1.1.13.1.4', // Breast Projection X-Ray For Presentation
  '1.2.840.10008.5.1.4.1.1.13.1.5', // Breast Projection X-Ray For Processing
  '1.2.840.10008.5.1.4.1.1.66.4', // Segmentation
]);

const rescaleTag = (
  metadata: DicomDataset | undefined,
  tag: string,
  frameIndex: number
) =>
  FUNCTIONAL_GROUP_RESCALE.has(getDatasetText(metadata, Tags.SOPClassUID))
    ? getFrameTag(metadata, tag, frameIndex)
    : getDatasetTag(metadata, tag);

const modalityLutRescale = (
  metadata: DicomDataset | undefined,
  frameIndex: number
) => ({
  // A zero slope reads as 1, as GDCM reads it.
  rescaleSlope:
    numberOr(rescaleTag(metadata, Tags.RescaleSlope, frameIndex), 1) || 1,
  rescaleIntercept: numberOr(
    rescaleTag(metadata, Tags.RescaleIntercept, frameIndex),
    0
  ),
});

/**
 * An RT Dose's stored values times Dose Grid Scaling are its doses (PS3.3
 * C.8.8.3). GDCM and DCMTK scale by it alone and leave unread a Rescale Slope
 * that a writer put beside it: the RT Dose IOD no longer includes the Modality
 * LUT module. Undefined when the scaling is absent or zero, so that the
 * rescale reads as it does for any class.
 */
function doseGridRescale(metadata: DicomDataset | undefined) {
  if (getDatasetText(metadata, Tags.SOPClassUID) !== SOP_CLASS_RT_DOSE)
    return undefined;
  const scaling = numberOr(getDatasetTag(metadata, Tags.DoseGridScaling), 0);
  return scaling === 0
    ? undefined
    : { rescaleSlope: scaling, rescaleIntercept: 0 };
}

export const readModalityRescale = (
  metadata: DicomDataset | undefined,
  frameIndex = 0
) => doseGridRescale(metadata) ?? modalityLutRescale(metadata, frameIndex);
