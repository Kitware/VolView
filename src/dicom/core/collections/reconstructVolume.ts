import type { InstanceFacts } from './planDicomCollections';
import { projectOnNormal, sliceNormalOf } from './instanceFacts';

/** The geometry a reconstruction judges. Nothing else about an instance. */
type ReconstructionMember = Pick<
  InstanceFacts,
  'orientation' | 'position' | 'pixelSpacing'
> & { frameReconstruction?: Reconstruction; numberOfFrames?: string };

export type IrregularReason =
  | 'unreadable-geometry'
  | 'repeated-position'
  | 'uneven-slice-spacing'
  | 'in-plane-shift'
  | 'mixed-pixel-spacing';

/**
 * What the members can be reconstructed as.
 *
 * `regular` means every consecutive pair of slice planes is the same distance
 * apart and the members share one in-plane grid, so member i is slice i of a
 * volume sampled at `sliceSpacing`. `irregular` means they do not: the members
 * still load, placed one slice apart at the step the stack does take, but no
 * lattice describes where they actually are.
 *
 * An absent slice spacing means there is nothing to derive one from, which one
 * member alone always is.
 */
export type Reconstruction =
  | { kind: 'regular'; sliceSpacing?: number }
  | {
      kind: 'irregular';
      reason: IrregularReason;
      sliceSpacing?: number;
    };

/**
 * How far apart two slice gaps may be and still be one lattice: a tenth of a
 * millimeter (capped at a tenth of the gap), or one part in a hundred of the
 * gap, whichever is larger. DICOM prints a position as a decimal string, so
 * the projection of an oblique stack onto its normal jitters in the last
 * digits; a genuine slab boundary or a missed slice is orders of magnitude
 * larger.
 */
const SLICE_SPACING_TOLERANCE_MM = 0.1;
const SLICE_SPACING_TOLERANCE_CAP = 0.1;
const SLICE_SPACING_RELATIVE_TOLERANCE = 0.01;

/**
 * How close two slice positions may be and still be one plane printed two
 * ways, in mm: a micrometer, or a tenth of the finest pixel spacing when that
 * is smaller, since micro-CT slices step as finely as their pixels.
 */
const SAME_PLANE_TOLERANCE_MM = 1e-3;
const SAME_PLANE_PIXEL_FRACTION = 0.1;

export const samePlaneTolerance = (
  members: ReadonlyArray<Pick<ReconstructionMember, 'pixelSpacing'>>
) =>
  members.reduce(
    (tolerance, { pixelSpacing }) =>
      Math.min(
        tolerance,
        ...(pixelSpacing ?? []).map(
          (spacing) => spacing * SAME_PLANE_PIXEL_FRACTION
        )
      ),
    SAME_PLANE_TOLERANCE_MM
  );

/** How many planes the positions sample, once copies of one plane are merged. */
export const countPlanes = (positions: number[], tolerance: number) => {
  const sorted = [...positions].sort((left, right) => left - right);
  return sorted.filter(
    (position, index) => index === 0 || position - sorted[index - 1] > tolerance
  ).length;
};

/** How far a slice may sit from the in-plane origin of the first, in mm. */
export const IN_PLANE_TOLERANCE_MM = 0.1;

// Added per mm along the stack: three decimal cosines tilt the normal by up to
// about 1e-3, while a gantry tilted even half a degree drifts 9e-3.
const IN_PLANE_DRIFT_TOLERANCE = 2e-3;

/** How far two in-plane sample spacings may differ and still be one grid. */
const PIXEL_SPACING_TOLERANCE_MM = 1e-4;

const spacingTolerance = (gap: number) =>
  Math.max(
    Math.min(
      SLICE_SPACING_TOLERANCE_MM,
      Math.abs(gap) * SLICE_SPACING_TOLERANCE_CAP
    ),
    Math.abs(gap) * SLICE_SPACING_RELATIVE_TOLERANCE
  );

// Lower median, so the step a stack is judged against is one of its own gaps.
const median = (values: number[]) =>
  [...values].sort((left, right) => left - right)[
    Math.floor((values.length - 1) / 2)
  ];

const subtract = (left: number[], right: number[]) =>
  left.map((value, index) => value - right[index]);

const scale = (vector: number[], factor: number) =>
  vector.map((value) => value * factor);

const maxAbs = (values: number[]) =>
  values.reduce((largest, value) => Math.max(largest, Math.abs(value)), 0);

const distance = (left: number[], right: number[]) =>
  Math.sqrt(
    subtract(left, right).reduce((sum, value) => sum + value * value, 0)
  );

/**
 * The step a stack that is no lattice still takes: the lower median of the
 * straight-line distance from each member to the next, in the order given.
 * A tilted gantry's slices, whose planes shift sideways as they advance, keep
 * the distance they were scanned at, and one slice shifted within its plane
 * does not stretch the rest. Undefined when a position is unreadable or the
 * members never move.
 */
const positionStep = (members: ReconstructionMember[]) => {
  const positions = members.map((member) => member.position);
  if (
    positions.length < 2 ||
    positions.some((position) => position === undefined)
  )
    return undefined;
  const gaps = positions
    .slice(1)
    .map((position, index) =>
      distance(position as number[], positions[index] as number[])
    );
  const step = median(gaps);
  return step > 0 ? step : undefined;
};

// A member with no pixel spacing at all is unknown, not different: only two
// spacings that both read and disagree describe two grids.
const mixedPixelSpacing = (members: ReconstructionMember[]) => {
  const spacings = members
    .map((member) => member.pixelSpacing)
    .filter((spacing): spacing is number[] => spacing !== undefined);
  return spacings.some(
    (spacing) =>
      maxAbs(subtract(spacing, spacings[0])) > PIXEL_SPACING_TOLERANCE_MM
  );
};

const irregular = (
  reason: IrregularReason,
  sliceSpacing: number | undefined
): Reconstruction => ({ kind: 'irregular', reason, sliceSpacing });

const inPlaneShifted = (
  members: ReconstructionMember[],
  axis: number[],
  along: number[]
) => {
  const inPlaneOf = (index: number) =>
    subtract(members[index].position as number[], scale(axis, along[index]));
  const origin = inPlaneOf(0);
  return members.some(
    (_member, index) =>
      maxAbs(subtract(inPlaneOf(index), origin)) >
      IN_PLANE_TOLERANCE_MM +
        Math.abs(along[index] - along[0]) * IN_PLANE_DRIFT_TOLERANCE
  );
};

/** What stops these members from describing a volume at all, if anything. */
const geometryFault = (
  members: ReconstructionMember[],
  axis: number[] | undefined,
  along: Array<number | undefined>
): IrregularReason | undefined => {
  if (along.some((position) => !Number.isFinite(position)))
    return 'unreadable-geometry';
  if (mixedPixelSpacing(members)) return 'mixed-pixel-spacing';
  if (inPlaneShifted(members, axis as number[], along as number[]))
    return 'in-plane-shift';
  return undefined;
};

/** The lattice the slice planes sit on, once they are known to be readable. */
const lattice = (along: number[], tolerance: number): Reconstruction => {
  if (along.length < 2) return { kind: 'regular' };

  const gaps = along.slice(1).map((position, index) => position - along[index]);
  const step = median(gaps);
  const count = along.length;
  // The mean gap keeps an irregular stack's extent, so a missing slice moves
  // its neighbors by less than half a slice and overlays stay registered.
  const mean = (along[count - 1] - along[0]) / gaps.length;
  const fallback = [mean, step].find((gap) => gap > tolerance);

  // Frames are judged in stored order, so a step backwards is not a repeat.
  if (countPlanes(along, tolerance) < count)
    return irregular('repeated-position', fallback);
  if (gaps.some((gap) => Math.abs(gap - step) > spacingTolerance(step)))
    return irregular('uneven-slice-spacing', fallback);

  // Every gap matches, so the endpoints fit the members better than any single
  // printed gap does.
  const drifts = along.some(
    (position, index) => Math.round((position - along[0]) / mean) !== index
  );
  return drifts
    ? irregular('uneven-slice-spacing', fallback)
    : { kind: 'regular', sliceSpacing: mean };
};

/** Whether the positions, in any order, sit one each on an even lattice. */
export const onEvenLattice = (positions: number[], tolerance: number) =>
  lattice(
    [...positions].sort((left, right) => left - right),
    tolerance
  ).kind === 'regular';

/**
 * Whether the members sit on one sampled volume, and where each one belongs in
 * it. Pure: the members are judged by their own geometry, in the order given.
 *
 * `normal` is the slice normal the positions are projected on. The planner
 * passes the one normal its orientation bucket agreed on; without it, the
 * first member's own cosines decide.
 */
export function reconstructVolume(
  members: ReconstructionMember[],
  normal?: number[]
): Reconstruction {
  if (
    members.length < 2 &&
    !members.some((member) => Number(member.numberOfFrames) > 1)
  )
    return { kind: 'regular' };

  const axis = normal ?? sliceNormalOf(members[0].orientation);
  const along = members.map((member) => projectOnNormal(axis, member.position));

  const fault = geometryFault(members, axis, along);
  return fault === undefined
    ? lattice(along as number[], samePlaneTolerance(members))
    : irregular(fault, positionStep(members));
}

/** One instance holding many frames is judged by its own frame geometry. */
export function reconstructInstances(
  members: ReconstructionMember[],
  normal?: number[]
) {
  const framePlan =
    members.length === 1 ? members[0].frameReconstruction : undefined;
  return framePlan ?? reconstructVolume(members, normal);
}
