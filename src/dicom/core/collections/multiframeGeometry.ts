import { sequenceItems, type DicomDataset } from '../metadata/dicomDataset';
import { readGeometryFacts, sliceNormalOf } from './instanceFacts';
import { reconstructVolume, type Reconstruction } from './reconstructVolume';
import { dot, orientationsAgree } from './orientation';
import { getDatasetModality, getDatasetText } from '../metadata/datasetAccess';
import { perFrameGroups, SHARED_GROUPS } from '../metadata/functionalGroups';

const FRAME_CONTENT = '00209111';
const STACK_ID = '00209056';
const TEMPORAL_POSITION_INDEX = '00209128';

/** The slice normal, turned to run from the first frame stored to the last. */
export function storageDirection(
  orientation: number[] | undefined,
  first: number[] | undefined,
  last: number[] | undefined
) {
  const normal = sliceNormalOf(orientation);
  const delta = first?.map((value, index) => (last ? last[index] - value : 0));
  const sign = normal && delta && dot(normal, delta) < 0 ? -1 : 1;
  return normal?.map((value) => value * sign);
}

const singleSpatialStack = (groups: DicomDataset[]) =>
  [STACK_ID, TEMPORAL_POSITION_INDEX].every((tag) => {
    const values = groups
      .map((group) =>
        getDatasetText(sequenceItems(group, FRAME_CONTENT)[0], tag)
      )
      .filter(Boolean);
    return new Set(values).size <= 1;
  });

// An OCT places its B-scans in the eye through a separate localizer, so
// frames without patient positions are still one evenly spaced raster.
const unpositionedOct = (
  metadata: DicomDataset,
  frames: ReturnType<typeof readGeometryFacts>[]
) =>
  getDatasetModality(metadata) === 'OPT' &&
  frames.every(({ position }) => position === undefined);

/**
 * Patient-space frames keep their stored pixel order. The third direction
 * follows the positions, which can run opposite the row/column cross product.
 */
export function multiframeGeometry(metadata: DicomDataset, count: number) {
  const groups = perFrameGroups(metadata);
  const shared = sequenceItems(metadata, SHARED_GROUPS);
  if (count < 2 || (shared.length === 0 && groups.length === 0))
    return undefined;
  // Frames past the per-frame groups read the shared or root tags alike.
  const frames = Array.from(
    { length: Math.min(count, groups.length + 1) },
    (_, index) => readGeometryFacts(metadata, index)
  );
  const first = frames[0];
  const direction = storageDirection(
    first.orientation,
    first.position,
    frames.at(-1)!.position
  );
  const reconstruction = reconstructVolume(frames, direction);
  const declared = frames.flatMap(({ orientation }) =>
    orientation === undefined ? [] : [orientation]
  );
  // Positions are judged along the orientation, which an unpositioned OCT
  // raster does without.
  const oriented =
    declared.length === frames.length || unpositionedOct(metadata, frames);
  const readable =
    groups.length === count &&
    singleSpatialStack(groups) &&
    oriented &&
    declared.every((orientation) =>
      orientationsAgree(declared[0], orientation)
    );
  const validated = (): Reconstruction => {
    if (readable && unpositionedOct(metadata, frames))
      return { kind: 'regular' };
    return readable
      ? reconstruction
      : {
          kind: 'irregular',
          reason: 'unreadable-geometry',
          sliceSpacing: reconstruction.sliceSpacing,
        };
  };
  return {
    ...first,
    direction,
    reconstruction: validated(),
    // Frames that are no one stack already warn, so only a stack is judged
    // for lean.
    frameOrientations: readable ? declared : [],
    framePositions: readable ? frames.map(({ position }) => position) : [],
  };
}
