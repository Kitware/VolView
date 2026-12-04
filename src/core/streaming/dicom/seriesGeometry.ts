import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { getDatasetText } from '@/src/dicom/core/metadata/datasetAccess';
import type { DicomDataset } from '@/src/dicom/core/metadata/dicomDataset';
import {
  getFrameText,
  perFrameGroups,
} from '@/src/dicom/core/metadata/functionalGroups';
import { orientationSkew } from '@/src/dicom/core/collections/instanceFacts';
import type { Volume } from '@/src/dicom/core/volume/allocateVolume';

const TOLERANCE = 1e-5;

const near = (a: number, b: number) => Math.abs(a - b) <= TOLERANCE;

/** One of `length` components every frame declares alike; NaN when any frame lacks or contradicts it. */
function framesAgree(
  dataset: DicomDataset,
  tag: string,
  component: number,
  length: number
) {
  const values = Array.from(
    { length: Math.max(1, perFrameGroups(dataset).length) },
    (_, frame) => {
      const parts = getFrameText(dataset, tag, frame).split('\\');
      return parts.length === length ? Number(parts[component]) : NaN;
    }
  );
  return values.every((value) => value > 0 && near(value, values[0]))
    ? values[0]
    : NaN;
}

/** The [column, row] spacing every frame declares; NaN where it does not. */
export const declaredPixelSpacing = (dataset: DicomDataset) => [
  framesAgree(dataset, Tags.PixelSpacing, 1, 2),
  framesAgree(dataset, Tags.PixelSpacing, 0, 2),
];

/** Why squared row and column cosines misplace the volume, if any member's were. */
export const skewReason = (members: Volume['members']) =>
  members.some(({ dataset }) => orientationSkew(dataset) !== undefined)
    ? 'The DICOM slice orientation is skewed; spatial reconstruction is required.'
    : null;

/** Whether the members are separate instances, not the parts of one concatenation. */
export const separateInstances = ({ members }: Volume) =>
  members.length > 1 &&
  getDatasetText(members[0].dataset, Tags.ConcatenationUID) === '';

const geometryReason = ({ reconstruction, members }: Volume) =>
  reconstruction.kind === 'irregular'
    ? 'The DICOM slices do not form one evenly spaced volume; spatial reconstruction is required.'
    : skewReason(members);

/**
 * Why the loaded volume is no physical lattice, and which loaded axes a
 * declaration calibrates. `inPlane` gives a member's [column, row] spacing.
 */
export function dicomVolumeGeometry(
  volume: Volume,
  spacing: ArrayLike<number>,
  inPlane = (dataset: DicomDataset) => declaredPixelSpacing(dataset)
) {
  const { members, reconstruction } = volume;
  const declared = members.map(({ dataset }) => inPlane(dataset));
  const slice =
    reconstruction.sliceSpacing ??
    (separateInstances(volume)
      ? NaN
      : framesAgree(members[0].dataset, Tags.SpacingBetweenSlices, 0, 1));
  return {
    reason: geometryReason(volume),
    calibratedAxes: [
      declared.every((axes) => near(axes[0], Math.abs(spacing[0]))),
      declared.every((axes) => near(axes[1], Math.abs(spacing[1]))),
      near(slice, Math.abs(spacing[2])),
    ],
  };
}
