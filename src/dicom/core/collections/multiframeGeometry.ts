import { sequenceItems, type DicomDataset } from '../metadata/dicomDataset';
import { gridFrames, readGeometryFacts, sliceNormalOf } from './instanceFacts';
import { reconstructVolume, type Reconstruction } from './reconstructVolume';
import { dot, orientationsAgree } from './orientation';
import { getDatasetText } from '../metadata/datasetAccess';
import { isOctTomography } from '../metadata/ophthalmic';
import { perFrameGroups, SHARED_GROUPS } from '../metadata/functionalGroups';
import { calibratedFrames } from '../volume/pixelFormat';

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
  isOctTomography(metadata) &&
  frames.every(({ position }) => position === undefined);

function validated(
  reconstruction: Reconstruction,
  readable: boolean,
  unpositionedOctRaster: boolean
): Reconstruction {
  if (!readable)
    return {
      kind: 'irregular',
      reason: 'unreadable-geometry',
      sliceSpacing: reconstruction.sliceSpacing,
    };
  return unpositionedOctRaster ? { kind: 'regular' } : reconstruction;
}

// Every frame an offset vector places, else the frames with functional
// groups of their own; the rest read the shared or top-level values.
const geometryFrames = (metadata: DicomDataset, count: number) => {
  const positions = gridFrames(metadata)?.positions;
  return positions
    ? positions.map((_position, index) => index)
    : calibratedFrames(metadata, count);
};

const hasFrameGeometry = (metadata: DicomDataset) =>
  gridFrames(metadata) !== undefined ||
  sequenceItems(metadata, SHARED_GROUPS).length > 0 ||
  perFrameGroups(metadata).length > 0;

/**
 * Whether the frames are one stack: an offset vector's when it places them,
 * else every frame's own group, all on one orientation.
 */
function oneStack(
  metadata: DicomDataset,
  count: number,
  declared: number[][],
  oriented: boolean
) {
  const grid = gridFrames(metadata);
  if (grid) return grid.positions !== undefined;
  const groups = perFrameGroups(metadata);
  return (
    groups.length === count &&
    singleSpatialStack(groups) &&
    oriented &&
    declared.every((orientation) => orientationsAgree(declared[0], orientation))
  );
}

/**
 * Patient-space frames keep their stored pixel order. The third direction
 * follows the positions, which can run opposite the row/column cross product.
 * An RT Dose's frames share one plane orientation and step along Grid Frame
 * Offset Vector, so they are one stack exactly when that vector places them.
 */
export function multiframeGeometry(metadata: DicomDataset, count: number) {
  if (count < 2 || !hasFrameGeometry(metadata)) return undefined;
  const frames = geometryFrames(metadata, count).map((index) =>
    readGeometryFacts(metadata, index)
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
  const unpositioned = unpositionedOct(metadata, frames);
  // Positions are judged along the orientation, which an unpositioned OCT
  // raster does without.
  const oriented = declared.length === frames.length || unpositioned;
  const readable = oneStack(metadata, count, declared, oriented);
  return {
    ...first,
    direction,
    reconstruction: validated(reconstruction, readable, unpositioned),
    // Frames that are no one stack already warn, so only a stack is judged
    // for lean.
    frameOrientations: readable ? declared : [],
    framePositions: readable ? frames.map(({ position }) => position) : [],
  };
}
