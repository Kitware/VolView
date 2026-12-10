import { getDatasetModality, getDatasetTag } from '../metadata/datasetAccess';
import { Tags } from '../metadata/dicomTags';
import { isDroppedRadiotherapy } from '../header/readDicomHeader';
import { headerRefusal } from '../pixels/nativeFrame';
import type { Instance } from './readInstance';

export type InstanceAdmission =
  | { kind: 'image' }
  | {
      kind: 'skipped';
      reason: 'unsupported-modality' | 'no-image';
      modality?: string;
    }
  | { kind: 'refused'; reason: string };

/** Whether a read instance holds an image to import, is skipped, or is refused. */
export function instanceAdmission(instance: Instance): InstanceAdmission {
  const modality = getDatasetModality(instance.dataset);
  // Checked first: the header reader stopped at their Modality, so Rows is
  // unread. RT Image and RT Dose are read in full and judged below.
  if (isDroppedRadiotherapy(modality))
    return { kind: 'skipped', reason: 'unsupported-modality', modality };
  // Reports, key objects and directories carry no pixel matrix to allocate.
  if (getDatasetTag(instance.dataset, Tags.Rows) === undefined)
    return { kind: 'skipped', reason: 'no-image', modality };
  const refused = headerRefusal(instance);
  return refused === undefined
    ? { kind: 'image' }
    : { kind: 'refused', reason: refused };
}
