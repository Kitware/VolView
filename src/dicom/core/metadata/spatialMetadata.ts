import type { DicomDataset } from './dicomDataset';
import { getFrameTag } from './functionalGroups';
import { Tags } from './dicomTags';
import { dicomNumberParts } from '../utils';

/** A positive spacing in mm, or the 1 mm display default. */
const spacingOr1 = (value: number) => (value > 0 ? value : 1);

/** Column and row spacing; one value means square pixels, and each axis falls back alone. */
export function readPixelSpacing(metadata: DicomDataset | undefined) {
  const [row, column = row] = dicomNumberParts(
    getFrameTag(metadata, Tags.PixelSpacing),
    2
  );
  return [spacingOr1(column), spacingOr1(row)];
}
