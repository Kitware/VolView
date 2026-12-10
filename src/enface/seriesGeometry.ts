import {
  orientationSkew,
  readInstanceFacts,
} from '@/src/dicom/core/collections/instanceFacts';
import type { Volume } from '@/src/dicom/core/volume/allocateVolume';

/** Why squared row and column cosines misplace the volume, if any member's were. */
export const skewReason = (members: Volume['members']) =>
  members.some(({ dataset }) => orientationSkew(dataset) !== undefined)
    ? 'The DICOM slice orientation is skewed; spatial reconstruction is required.'
    : null;

/** Whether the members are separate instances, not the parts of one concatenation. */
export const separateInstances = ({ members }: Volume) =>
  members.length > 1 &&
  readInstanceFacts(members[0].dataset).concatenationUid === undefined;

/** Why the members do not sit on one evenly spaced lattice, if they do not. */
export const irregularReason = ({ reconstruction }: Volume) =>
  reconstruction.kind === 'irregular'
    ? 'The DICOM slices do not form one evenly spaced volume; spatial reconstruction is required.'
    : null;

/** Why the loaded volume is no physical lattice, if it is not. */
export const geometryReason = (volume: Volume) =>
  irregularReason(volume) ?? skewReason(volume.members);
