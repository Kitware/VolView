import { cachedBy, numberOr } from '../utils';
import { orientationsAgree } from './orientation';
import { groupBy } from './groupBy';
import {
  splitOverlappingAcquisitions,
  type PositionOf,
} from './splitOverlappingAcquisitions';
import { projectOnNormal, sliceNormalOf } from './instanceFacts';
import { storageDirection } from './multiframeGeometry';
import {
  IN_PLANE_TOLERANCE_MM,
  samePlaneTolerance,
  reconstructVolume,
  type IrregularReason,
  type Reconstruction,
} from './reconstructVolume';

/**
 * Facts read once per instance from its metadata. Plain data: the planner
 * never sees a source, a store, or an itk-wasm task.
 */
export type InstanceFacts = {
  // Identity. Instances without a SOP Instance UID are never deduplicated.
  sopInstanceUid?: string;
  /**
   * What the instance is, which decides how it shows, so two copies of one
   * SOP Instance UID that differ in it conflict.
   */
  sopClassUid?: string;

  // Acquisition descriptors split spatial stacks only where their ranges overlap.
  seriesNumber?: string;
  sequenceName?: string;
  sliceThickness?: string;
  seriesDate?: string;
  // Pixel shape must agree before slices can share an allocation.
  rows?: string;
  columns?: string;
  samplesPerPixel: string;
  numberOfFrames: string;
  /** Set only for MONOCHROME1, whose stored values display inverted. */
  photometricInterpretation?: 'MONOCHROME1';

  // Geometry. Any of these may be unreadable.
  orientation?: number[];
  position?: number[];
  projectedPosition?: number;
  pixelSpacing?: number[];
  /** Geometry of the frames within one instance. */
  frameReconstruction?: Reconstruction;
  /** The readable axes of each frame within one instance. */
  frameOrientations?: number[][];
  /** Where each frame within one instance sits, when they form one stack. */
  framePositions?: Array<number[] | undefined>;

  // Ordering fallback.
  instanceNumber?: number;

  // Semantic partition facts: what distinguishes one scan of a range from
  // another within a series. Normalized for equality.
  acquisitionNumber?: string;
  temporalPositionIdentifier?: string;
  echoNumbers?: string;
  diffusionBValue?: string;

  // One instance's frames split over the instances sharing a concatenation
  // UID, each holding the offset of its first frame in the whole.
  concatenationUid?: string;
  concatenationFrameOffset?: number;

  // A SEG object loads from its own file alone.
  segmentation?: true;
};

export type CollectionKey = {
  seriesKey: string;
  parts: Array<[string, string | undefined]>;
};

export type DicomCollection = {
  key: CollectionKey;
  // Ordered by position when every one reads, else by instance number when
  // every one reads, else as given.
  members: InstanceFacts[];
  // The axes the members were ordered and judged on. Allocation must build
  // on these too, or the warnings describe a volume other than the one shown.
  orientation?: number[];
  reconstruction: Reconstruction;
  // Names the scan the collection was separated out as ('acquisition 2',
  // 'phase 3, echo 1'); absent when nothing separated it from its series.
  label?: string;
  // Conditions the user should hear about: the collection loads, but not as
  // the sound volume its series promised.
  warnings: string[];
};

type PlanInput = {
  seriesKey: string;
  instances: InstanceFacts[];
};

// The hard facts, in the order they appear in a collection key.
const HARD_FACT_RULES = [
  'rows',
  'columns',
  'samplesPerPixel',
  'numberOfFrames',
  'photometricInterpretation',
] as const;

// The parts of one instance differ in how many of its frames they hold.
const PART_FACT_RULES = HARD_FACT_RULES.filter(
  (rule) => rule !== 'numberOfFrames'
);

const ORIENTATION_RULE = 'orientation';

const UNREADABLE_POSITION_LABEL = 'position unknown';

export const REPEATED_POSITIONS_WARNING =
  'holds repeated slice positions that no tag separates. Its slice spacing ' +
  'and measurements along the slice axis may be wrong.';

export const IRREGULAR_VOLUME_WARNING =
  'does not sample one regular volume: its slices are not evenly spaced on ' +
  'one grid. They were placed at equal steps in the order shown, so ' +
  'positions and measurements along the slice axis may be wrong.';

export const NONPARALLEL_SLICES_WARNING =
  'holds slices that are not parallel to one another. They were stacked on ' +
  'the axes most of them declare, so positions and measurements may be wrong.';

export const IN_PLANE_SHIFT_WARNING =
  'holds slices that are offset within their own plane from one to the next, ' +
  'as a tilted gantry produces. They were stacked without correcting for the ' +
  'offset, so positions and measurements across slices may be wrong.';

// A repeated position makes a stack irregular too, and already carries a
// warning of its own.
const RECONSTRUCTION_WARNINGS: Record<IrregularReason, string[]> = {
  'unreadable-geometry': [],
  'repeated-position': [],
  'uneven-slice-spacing': [IRREGULAR_VOLUME_WARNING],
  'in-plane-shift': [IN_PLANE_SHIFT_WARNING],
  'mixed-pixel-spacing': [IRREGULAR_VOLUME_WARNING],
};

export const UNREADABLE_FRAME_GEOMETRY_WARNING =
  'holds frames whose spatial geometry could not be established. They were ' +
  'placed at equal steps in the order stored, so positions and measurements ' +
  'along the slice axis may be wrong.';

const reconstructionWarnings = (
  reconstruction: Reconstruction,
  intraInstance: boolean
) => {
  if (reconstruction.kind === 'regular') return [];
  if (intraInstance && reconstruction.reason === 'unreadable-geometry')
    return [UNREADABLE_FRAME_GEOMETRY_WARNING];
  if (intraInstance && reconstruction.reason === 'repeated-position')
    return [REPEATED_POSITIONS_WARNING];
  return RECONSTRUCTION_WARNINGS[reconstruction.reason];
};

let nextAnonymousKey = 0;

// Instance facts are cached for the lifetime of their metadata. Object identity
// survives replanning without retaining discarded facts, and the prefix cannot
// be a DICOM UID, whose alphabet contains only digits and dots.
const anonymousKey = cachedBy<InstanceFacts, string>(
  () => `anonymous:${nextAnonymousKey++}`
);

const instanceKey = (instance: InstanceFacts) =>
  instance.sopInstanceUid ?? anonymousKey(instance);

// Absent UIDs sort last so a missing identity never becomes a bucket representative.
const compareUid = (left: string | undefined, right: string | undefined) => {
  if (left === right) return 0;
  if (left === undefined) return 1;
  if (right === undefined) return -1;
  return left < right ? -1 : 1;
};

const compareBySopUid = (left: InstanceFacts, right: InstanceFacts) =>
  compareUid(left.sopInstanceUid, right.sopInstanceUid);

const readableNumber = (value: number | undefined): value is number =>
  value !== undefined && Number.isFinite(value);

// Unreadable numbers sort last so they never win a tie-break.
const compareNumber = (left: number | undefined, right: number | undefined) => {
  if (!readableNumber(left)) return readableNumber(right) ? 1 : 0;
  if (!readableNumber(right)) return -1;
  return left === right ? 0 : left - right;
};

// Instances without a SOP Instance UID all tie on it, so their position and
// instance number keep the greedy orientation walk off input order.
const compareWalkOrder = (left: InstanceFacts, right: InstanceFacts) =>
  compareBySopUid(left, right) ||
  compareNumber(left.projectedPosition, right.projectedPosition) ||
  compareNumber(left.instanceNumber, right.instanceNumber);

const readableOrientation = (value: number[] | undefined): value is number[] =>
  value !== undefined &&
  value.length === 6 &&
  value.every((v) => Number.isFinite(v));

const orientationValue = (orientation: number[]) =>
  orientation.map(String).join(',');

// Ties go to the first walked, so they are decided the same way whatever order
// the files arrived in. Undefined when no member declares readable axes.
const mostDeclared = (members: InstanceFacts[]) => {
  const orientations = [...members]
    .sort(compareWalkOrder)
    .map((member) => member.orientation)
    .filter(readableOrientation);
  const counts = new Map<string, number>();
  orientations.forEach((orientation) => {
    const value = orientationValue(orientation);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  });
  const countOf = (orientation: number[]) =>
    counts.get(orientationValue(orientation)) as number;
  return orientations.length === 0
    ? undefined
    : orientations.reduce((best, orientation) =>
        countOf(orientation) > countOf(best) ? orientation : best
      );
};

/**
 * How far a member's far corner sits from where the volume axes put it, in
 * mm. A volume has one direction, so a slice leaning off it is resampled
 * nowhere: its samples are simply shown as if it did not lean.
 */
const leanOffAxes = (
  axes: number[],
  member: InstanceFacts,
  orientation = member.orientation
) => {
  if (!readableOrientation(orientation) || member.pixelSpacing === undefined)
    return 0;
  const [rowSpacing, columnSpacing] = member.pixelSpacing;
  const width = Number(member.columns) * columnSpacing;
  const height = Number(member.rows) * rowSpacing;
  return Math.hypot(
    ...[0, 1, 2].map(
      (i) =>
        width * (orientation[i] - axes[i]) +
        height * (orientation[i + 3] - axes[i + 3])
    )
  );
};

const nonparallel = (axes: number[] | undefined, members: InstanceFacts[]) =>
  axes !== undefined &&
  members.some((member) =>
    (member.frameOrientations ?? [member.orientation]).some(
      (orientation) =>
        leanOffAxes(axes, member, orientation) > IN_PLANE_TOLERANCE_MM
    )
  );

// Split values that both read as numbers compare as numbers, so echo 2
// precedes echo 10; an absent value sorts last.
const compareValues = (left?: string, right?: string) => {
  if (left !== undefined && right !== undefined) {
    const [a, b] = [left, right].map((text) => numberOr(text, NaN));
    if (Number.isFinite(a) && Number.isFinite(b) && a !== b) return a - b;
  }
  return compareUid(left, right);
};

/** The order collections are listed in: by series, then part by part. */
export const compareCollectionKeys = (
  left: CollectionKey,
  right: CollectionKey
) => {
  const length = Math.max(left.parts.length, right.parts.length);
  return Array.from({ length }, (_, index) => {
    const [leftRule, leftValue] = left.parts[index] ?? [];
    const [rightRule, rightValue] = right.parts[index] ?? [];
    return (
      compareValues(leftRule, rightRule) || compareValues(leftValue, rightValue)
    );
  }).reduce(
    (order, next) => order || next,
    compareValues(left.seriesKey, right.seriesKey)
  );
};

const hardFactSignature = (instance: InstanceFacts) =>
  JSON.stringify(HARD_FACT_RULES.map((rule) => instance[rule]));

const hardFactParts = (instance: InstanceFacts) =>
  HARD_FACT_RULES.map(
    (rule) => [rule, instance[rule]] as [string, string | undefined]
  );

const named = (name: string) => (value: string | undefined) =>
  `${name} ${value ?? 'unknown'}`;

// How a label names each hard fact that differs within its series.
const HARD_FACT_LABELS: Record<
  (typeof HARD_FACT_RULES)[number],
  (value: string | undefined) => string | undefined
> = {
  rows: named('rows'),
  columns: named('columns'),
  samplesPerPixel: named('components'),
  numberOfFrames: named('frames'),
  // Only MONOCHROME1 is named: every other image displays as stored.
  photometricInterpretation: (value) => value,
};

const hardFactLabeler = (all: InstanceFacts[]) => {
  const rules = HARD_FACT_RULES.filter((rule) =>
    all.some((member) => member[rule] !== all[0][rule])
  );
  return (instance: InstanceFacts) =>
    rules
      .map((rule) => HARD_FACT_LABELS[rule](instance[rule]))
      .filter(Boolean)
      .join(', ');
};

/**
 * Greedy bucketing walked in SOP Instance UID order, so the representative
 * whose cosines become the key, and the membership the greedy walk produces,
 * do not depend on input order.
 */
const bucketByOrientation = (instances: InstanceFacts[]) => {
  const references: number[][] = [];
  const bucketOf = new Map<InstanceFacts, number>();

  const walked = [...instances].sort(compareWalkOrder);
  walked.forEach((instance) => {
    const { orientation } = instance;
    if (!readableOrientation(orientation)) {
      bucketOf.set(instance, -1);
      return;
    }
    const found = references.findIndex((reference) =>
      orientationsAgree(reference, orientation)
    );
    bucketOf.set(
      instance,
      found >= 0 ? found : references.push(orientation) - 1
    );
  });

  // One normal for the whole bucket: two members agree within the tolerance,
  // so projecting each on its own cosines would spread one slice plane over
  // several positions. The reference stays the key, which a collection ID is
  // minted from; the axes are the ones most members declare, so a stray slice
  // that happens to be walked first does not lean every other one.
  const walkedIn = groupBy(walked, (instance) => bucketOf.get(instance));
  const buckets = references.map((reference, index) => ({
    value: orientationValue(reference) as string | undefined,
    normal: sliceNormalOf(mostDeclared(walkedIn.get(index)!)),
    members: [] as InstanceFacts[],
  }));
  const unreadable = {
    value: undefined,
    normal: undefined,
    members: [] as InstanceFacts[],
  };

  instances.forEach((instance) => {
    const index = bucketOf.get(instance) ?? -1;
    const bucket = index === -1 ? unreadable : buckets[index];
    bucket.members.push(instance);
  });

  return unreadable.members.length > 0 ? [...buckets, unreadable] : buckets;
};

const compareTied = (left: InstanceFacts, right: InstanceFacts) =>
  compareNumber(left.instanceNumber, right.instanceNumber) ||
  compareWalkOrder(left, right);

// Copies of one plane break on the instance number, keeping the scanner's own
// sequence for them; planes chain as countPlanes merges them. Position stays
// primary between planes: the allocator places slot i at origin + i * spacing
// along the normal, so any order that is not monotone in position mirrors or
// scrambles the volume.
const orderByPosition = (members: InstanceFacts[], positionOf: PositionOf) => {
  const at = (member: InstanceFacts) => positionOf(member) as number;
  const tolerance = samePlaneTolerance(members);
  const sorted = [...members].sort((left, right) => at(left) - at(right));
  const planes = sorted.reduce<InstanceFacts[][]>((runs, member, index) => {
    const samePlane =
      index > 0 && at(member) - at(sorted[index - 1]) <= tolerance;
    if (samePlane) runs[runs.length - 1].push(member);
    else runs.push([member]);
    return runs;
  }, []);
  return planes.flatMap((plane) => plane.sort(compareTied));
};

const orderMembers = (members: InstanceFacts[], positionOf: PositionOf) => {
  if (members.every((m) => readableNumber(positionOf(m))))
    return orderByPosition(members, positionOf);
  if (members.every((m) => readableNumber(m.instanceNumber)))
    return [...members].sort(compareTied);
  return [...members];
};

// An image with neither a position nor an orientation, such as a radiograph,
// has no place in space, so no set of them can be shown to sample a volume.
const unplaced = (instance: InstanceFacts) =>
  instance.position === undefined && instance.orientation === undefined;

const standsAlone = (instance: InstanceFacts) =>
  Number(instance.numberOfFrames) > 1 ||
  unplaced(instance) ||
  instance.concatenationUid !== undefined ||
  instance.segmentation === true;

const concatenated = (group: InstanceFacts[]) =>
  group.length > 1 && group[0].concatenationUid !== undefined;

const frameTotal = (parts: InstanceFacts[]) =>
  parts.reduce((sum, part) => sum + Number(part.numberOfFrames), 0);

const compareFrameOffset = (left: InstanceFacts, right: InstanceFacts) =>
  compareNumber(
    left.concatenationFrameOffset,
    right.concatenationFrameOffset
  ) || compareWalkOrder(left, right);

// Each part's frames begin where the previous part's end.
const tiles = (parts: InstanceFacts[]) =>
  parts.every((part, index) =>
    index === 0
      ? part.concatenationFrameOffset !== undefined
      : part.concatenationFrameOffset ===
        (parts[index - 1].concatenationFrameOffset as number) +
          Number(parts[index - 1].numberOfFrames)
  );

const partSignature = (instance: InstanceFacts) =>
  JSON.stringify([
    ...PART_FACT_RULES.map((rule) => instance[rule]),
    instance.concatenationUid,
  ]);

/**
 * One group per multi-frame instance, except that the parts of a
 * concatenation whose offsets tile its frames are one instance again.
 */
const standaloneGroups = (instances: InstanceFacts[]) => [
  ...instances
    .filter((instance) => instance.concatenationUid === undefined)
    .map((instance) => [instance]),
  ...[
    ...groupBy(
      instances.filter((instance) => instance.concatenationUid !== undefined),
      partSignature
    ).values(),
  ].flatMap((parts) => {
    const ordered = [...parts].sort(compareFrameOffset);
    return tiles(ordered) ? [ordered] : ordered.map((part) => [part]);
  }),
];

// The facts a group is keyed and labeled by: a joined concatenation holds
// the frames of every part.
const groupFacts = (group: InstanceFacts[]) =>
  concatenated(group)
    ? { ...group[0], numberOfFrames: String(frameTotal(group)) }
    : group[0];

// Without frame geometry of its own, only a single-frame part is placed.
const framePositionsOf = (part: InstanceFacts) =>
  part.framePositions ??
  (Number(part.numberOfFrames) > 1 ? [undefined] : [part.position]);

/**
 * The parts' frames judged as one stack, along the direction they are stored
 * in. A part that is no regular stack of its own leaves the whole none either.
 */
const concatenationReconstruction = (
  parts: InstanceFacts[],
  orientation: number[] | undefined
): Reconstruction => {
  const irregularPart = parts
    .map((part) => part.frameReconstruction)
    .find((reconstruction) => reconstruction?.kind === 'irregular');
  if (irregularPart !== undefined) return irregularPart;
  const frames = parts.flatMap((part) =>
    framePositionsOf(part).map((position) => ({
      position,
      pixelSpacing: part.pixelSpacing,
    }))
  );
  // Only unpositioned OCT makes a regular part without frame positions.
  if (
    parts.every((part) => part.frameReconstruction?.kind === 'regular') &&
    frames.every(({ position }) => position === undefined)
  )
    return { kind: 'regular' };
  return reconstructVolume(
    frames,
    storageDirection(orientation, frames[0].position, frames.at(-1)!.position)
  );
};

export function planDicomCollections({ seriesKey, instances }: PlanInput) {
  const groups = [
    ...groupBy(
      instances.filter((instance) => !standsAlone(instance)),
      hardFactSignature
    ).values(),
    ...standaloneGroups(instances.filter(standsAlone)),
  ];
  const labelHardFacts = hardFactLabeler(groups.map(groupFacts));
  const positionOn =
    (normal: number[] | undefined): PositionOf =>
    (member) =>
      projectOnNormal(normal, member.position);
  // A joined concatenation is placed by its first part, as one instance is.
  const parts = groups.flatMap((group) =>
    bucketByOrientation(concatenated(group) ? [group[0]] : group).flatMap(
      (bucket) =>
        splitOverlappingAcquisitions(
          bucket.members,
          positionOn(bucket.normal)
        ).map((part) => ({ group, bucket, part }))
    )
  );

  // Only a slice kept out of a volume of its series is named for its position.
  const placed = parts.some(({ part }) => !part.unreadablePositions);
  const unreadableLabel = (unreadable: boolean) =>
    unreadable && placed ? UNREADABLE_POSITION_LABEL : undefined;

  return parts
    .map(({ group, bucket, part }) => {
      const joined = concatenated(group);
      const facts = groupFacts(group);
      // A separated pass is a volume of its own, so it takes its own axes.
      const orientation = mostDeclared(part.members);
      const normal = sliceNormalOf(orientation);
      const members = joined
        ? group
        : orderMembers(part.members, positionOn(normal));
      // One instance holding many frames is judged by its own frame geometry.
      const framePlan =
        members.length === 1 ? members[0].frameReconstruction : undefined;
      const reconstruction = joined
        ? concatenationReconstruction(group, orientation)
        : (framePlan ?? reconstructVolume(members, normal));
      // Called only for a standalone group: instanceKey mints a key for an
      // anonymous instance.
      const instancePart = (): [string, string | undefined] =>
        joined
          ? ['concatenation', facts.concatenationUid]
          : ['instance', instanceKey(group[0])];
      const key: CollectionKey = {
        seriesKey,
        parts: [
          ...hardFactParts(facts),
          [ORIENTATION_RULE, bucket.value],
          ...part.parts,
          ...(standsAlone(facts) ? [instancePart()] : []),
        ],
      };
      return {
        key,
        members,
        orientation,
        reconstruction,
        label:
          [
            labelHardFacts(facts),
            part.label,
            unreadableLabel(part.unreadablePositions),
          ]
            .filter(Boolean)
            .join(', ') || undefined,
        warnings: [
          ...(part.repeatedPositions ? [REPEATED_POSITIONS_WARNING] : []),
          ...reconstructionWarnings(
            reconstruction,
            joined || framePlan !== undefined
          ),
          ...(nonparallel(orientation, members)
            ? [NONPARALLEL_SLICES_WARNING]
            : []),
        ],
      };
    })
    .sort((left, right) => compareCollectionKeys(left.key, right.key));
}
