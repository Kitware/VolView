import type { Instance } from '../instance/readInstance';
import {
  instanceIdentity,
  type InstanceCollectionUpdate,
} from '../collections/instanceRegistry';
import type { VolumeBuffer } from './pixelFormat';
import type { Reconstruction } from '../collections/reconstructVolume';
import { planVolumeAllocation, type volumeLayout } from './volumeLayout';

type Triple = [number, number, number];
type Vector3 = Readonly<Triple>;
type Layout = ReturnType<typeof volumeLayout>;

/**
 * One buffer plus the geometry that places it. Everything is immutable except
 * `data`, `loaded` and `sliceRanges`, which only `loadVolume` writes: `data`
 * also through the view of a unit's slices it hands that unit's decoder.
 */
export type Volume = Readonly<{
  /** Planned order; each member fills its frames' run of slices. */
  members: readonly Instance[];
  /** The first slice each member fills. */
  firstSlices: readonly number[];
  /** Columns, rows, slices. */
  dimensions: Vector3;
  components: number;
  origin: Vector3;
  /** Row-major 3x3: row direction, column direction, slice direction. */
  direction: readonly number[];
  spacing: Vector3;
  /** Per axis, whether the headers declare its spacing rather than a stand-in filling it. */
  spacingDeclared: Readonly<[boolean, boolean, boolean]>;
  reconstruction: Reconstruction;
  /** Allocation warnings as [title, details]. */
  warnings: ReadonlyArray<readonly [string, string]>;
  data: VolumeBuffer;
  /** 1 where a slice holds decoded pixels, indexed by slice. */
  loaded: Uint8Array;
  /**
   * Per component, the [min, max] of the unit that loaded each slice: slice
   * s, component c at (s * components + c) * 2. Read only for loaded slices.
   */
  sliceRanges: Float64Array;
}>;

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1];

/** The slices one member fills, one per frame, from `first` up to `end`. */
export const memberSpan = (volume: Volume, member: number) => ({
  first: volume.firstSlices[member],
  end: volume.firstSlices[member + 1] ?? volume.dimensions[2],
});

/** Whether every slice from `first` up to `end` is loaded. */
export const allLoaded = (volume: Volume, first: number, end: number) =>
  !volume.loaded.subarray(first, end).includes(0);

/** Whether any slice from `first` up to `end` is loaded. */
export const anyLoaded = (volume: Volume, first: number, end: number) =>
  volume.loaded.subarray(first, end).includes(1);

export const memberLoaded = (volume: Volume, member: number) => {
  const { first, end } = memberSpan(volume, member);
  return allLoaded(volume, first, end);
};

export const sliceLength = (volume: Volume) =>
  volume.dimensions[0] * volume.dimensions[1] * volume.components;

/** The entries of `sliceRanges` one slice holds. */
const rangesPerSlice = (volume: Volume) => volume.components * 2;

function copyMember(
  volume: Volume,
  member: number,
  previous: Volume,
  from: number
) {
  const source = memberSpan(previous, from);
  const target = memberSpan(volume, member);
  const sameLength = source.end - source.first === target.end - target.first;
  if (!sameLength) return;
  const length = sliceLength(volume);
  const span = rangesPerSlice(volume);
  const loaded = previous.loaded.subarray(source.first, source.end);
  for (const { first, end } of loadedRuns(loaded)) {
    const read = source.first + first;
    const write = target.first + first;
    const count = end - first;
    volume.data.set(
      previous.data.subarray(read * length, (read + count) * length),
      write * length
    );
    volume.sliceRanges.set(
      previous.sliceRanges.subarray(read * span, (read + count) * span),
      write * span
    );
    volume.loaded.fill(1, write, write + count);
  }
}

// Decoded slices follow their instance, whose slot may have moved.
function copyDecoded(volume: Volume, previous: Volume) {
  const previousIndex = new Map(
    previous.members.map((member, index) => [instanceIdentity(member), index])
  );
  volume.members.forEach((member, index) => {
    const from = previousIndex.get(instanceIdentity(member));
    if (from !== undefined) copyMember(volume, index, previous, from);
  });
}

/** Same element type and slice shape, so decoded slices carry over as they are. */
const samePixelShape = (previous: Volume, layout: Layout) =>
  previous.data.constructor === layout.bufferType &&
  previous.components === layout.samplesPerPixel &&
  previous.dimensions[0] === layout.columns &&
  previous.dimensions[1] === layout.rows;

const sameShape = (previous: Volume, layout: Layout) =>
  samePixelShape(previous, layout) && previous.dimensions[2] === layout.slices;

const sameSlots = (
  previous: Volume,
  members: readonly Instance[],
  firstSlices: readonly number[]
) =>
  previous.members.length === members.length &&
  members.every(
    (member, index) =>
      instanceIdentity(member) === instanceIdentity(previous.members[index]) &&
      firstSlices[index] === previous.firstSlices[index]
  );

/**
 * The samples, loaded flags and slice ranges of a new volume. A declared frame
 * count too large to allocate fails with the size it asked for, not the
 * engine's message.
 */
function allocatedBuffers(layout: Layout) {
  const { columns, rows, slices, samplesPerPixel, bufferType } = layout;
  const length = columns * rows * slices * samplesPerPixel;
  const rangeLength = slices * samplesPerPixel * 2;
  try {
    return {
      data: new bufferType(length),
      loaded: new Uint8Array(slices),
      sliceRanges: new Float64Array(rangeLength),
    };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    const bytes =
      length * bufferType.BYTES_PER_ELEMENT +
      slices +
      rangeLength * Float64Array.BYTES_PER_ELEMENT;
    throw new Error(
      `A volume of ${columns}x${rows}x${slices} (${bytes} bytes) could not be allocated`,
      { cause: error }
    );
  }
}

/** The previous buffers when the layout keeps their slots and element type, else new ones. */
function buffersFor(
  layout: Layout,
  members: readonly Instance[],
  previous?: Volume
) {
  if (
    previous &&
    sameShape(previous, layout) &&
    sameSlots(previous, members, layout.firstSlices)
  )
    return {
      data: previous.data,
      loaded: previous.loaded,
      sliceRanges: previous.sliceRanges,
    };
  return allocatedBuffers(layout);
}

/**
 * Allocates the volume a planned image collection fills. When the plan keeps
 * the slots and element type of `previous`, the volume shares its buffers, so
 * `previous` must stop loading before the volume starts. Otherwise slices
 * already decoded there are copied across when the slice shape and element
 * type are unchanged.
 */
export function allocateVolume(
  update: Pick<InstanceCollectionUpdate, 'collection' | 'members'>,
  previous?: Volume
) {
  const { collection, members } = update;
  const { layout, warnings } = planVolumeAllocation(
    members,
    collection.orientation,
    collection.reconstruction
  );
  const { columns, rows, slices, samplesPerPixel } = layout;
  const volume: Volume = Object.freeze({
    members: Object.freeze([...members]),
    firstSlices: Object.freeze(layout.firstSlices),
    dimensions: [columns, rows, slices] as const,
    components: samplesPerPixel,
    origin: (layout.origin ?? [0, 0, 0]) as Triple,
    direction: layout.direction ?? IDENTITY,
    spacing: layout.spacing as Triple,
    spacingDeclared: layout.spacingDeclared as [boolean, boolean, boolean],
    reconstruction: layout.reconstruction,
    warnings,
    ...buffersFor(layout, members, previous),
  });
  if (
    previous &&
    volume.data !== previous.data &&
    samePixelShape(previous, layout)
  )
    copyDecoded(volume, previous);
  return volume;
}

/** Each run of loaded slices, from `first` up to `end`. */
function* loadedRuns(loaded: Uint8Array) {
  for (let first = loaded.indexOf(1); first !== -1; ) {
    const stop = loaded.indexOf(0, first);
    const end = stop === -1 ? loaded.length : stop;
    yield { first, end };
    first = stop === -1 ? -1 : loaded.indexOf(1, stop);
  }
}

/**
 * Marks slices `first` up to `end` loaded by a unit whose samples span
 * `range`, per component.
 */
export function recordLoaded(
  volume: Volume,
  first: number,
  end: number,
  range: ReadonlyArray<readonly [number, number]>
) {
  const { components, sliceRanges } = volume;
  for (let slice = first; slice < end; slice += 1)
    for (let component = 0; component < components; component += 1)
      sliceRanges.set(range[component], (slice * components + component) * 2);
  volume.loaded.fill(1, first, end);
}

/**
 * Per-component [min, max] over the loaded slices; empty when none are. A
 * unit's slices load together, so their recorded ranges combine to the range
 * of the loaded samples without reading them.
 */
export function loadedRange(volume: Volume) {
  const { components, sliceRanges } = volume;
  const ranges: Array<[number, number]> = [];
  volume.loaded.forEach((isLoaded, slice) => {
    if (isLoaded === 0) return;
    for (let component = 0; component < components; component += 1) {
      const at = (slice * components + component) * 2;
      const [min, max] = ranges[component] ?? [Infinity, -Infinity];
      ranges[component] = [
        Math.min(min, sliceRanges[at]),
        Math.max(max, sliceRanges[at + 1]),
      ];
    }
  });
  return ranges;
}

/** Per-component [min, max] of interleaved samples, ignoring NaN. */
export function componentRanges(
  samples: ArrayLike<number>,
  components: number
) {
  return Array.from({ length: components }, (_, component) => {
    let min = Infinity;
    let max = -Infinity;
    for (let index = component; index < samples.length; index += components) {
      const value = samples[index];
      if (value < min) min = value;
      if (value > max) max = value;
    }
    return [min, max] as [number, number];
  });
}
