import type { Maybe } from '@/src/types';
import { isCineImage } from '@/src/core/cine/isCineImage';

/**
 * Why an image cannot hold a painted segmentation, or '' when it can. A clip
 * is a stack of unrelated frames, so a mask drawn across it means nothing and
 * would save as an empty 2D file. Shapes still sit on a clip's frames.
 */
export const labelmapUnavailableReason = (imageId: Maybe<string>) =>
  isCineImage(imageId) ? 'A clip cannot hold a painted segmentation' : '';
