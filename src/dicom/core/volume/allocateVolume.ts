import type { Instance } from '../instance/readInstance';
import {
  instanceIdentity,
  type InstanceCollectionUpdate,
} from '../collections/instanceRegistry';
import type { VolumeBuffer } from './pixelFormat';
import type { Reconstruction } from '../collections/reconstructVolume';
import { planVolumeAllocation } from './volumeLayout';

type Triple = [number, number, number];
type Vector3 = Readonly<Triple>;

/**
 * One buffer plus the geometry that places it. Everything is immutable except
 * `data` and `loaded`, which only `loadVolume` writes.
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
  reconstruction: Reconstruction;
  /** Allocation warnings as [title, details]. */
  warnings: ReadonlyArray<readonly [string, string]>;
  data: VolumeBuffer;
  /** 1 where a slice holds decoded pixels, indexed by slice. */
  loaded: Uint8Array;
}>;

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1];

/** The slices one member fills, one per frame, from `first` up to `end`. */
export const memberSpan = (volume: Volume, member: number) => ({
  first: volume.firstSlices[member],
  end: volume.firstSlices[member + 1] ?? volume.dimensions[2],
});

export const memberLoaded = (volume: Volume, member: number) => {
  const { first, end } = memberSpan(volume, member);
  return !volume.loaded.subarray(first, end).includes(0);
};

export const sliceLength = (volume: Volume) =>
  volume.dimensions[0] * volume.dimensions[1] * volume.components;

const samePixelShape = (volume: Volume, previous: Volume) =>
  volume.data.constructor === previous.data.constructor &&
  volume.dimensions[0] === previous.dimensions[0] &&
  volume.dimensions[1] === previous.dimensions[1] &&
  volume.components === previous.components;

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
  const loaded = previous.loaded.subarray(source.first, source.end);
  for (const { first, end } of loadedRuns(loaded)) {
    volume.data.set(
      previous.data.subarray(
        (source.first + first) * length,
        (source.first + end) * length
      ),
      (target.first + first) * length
    );
    volume.loaded.fill(1, target.first + first, target.first + end);
  }
}

// Decoded slices follow their instance, whose slot may have moved.
function copyDecoded(volume: Volume, previous: Volume) {
  if (!samePixelShape(volume, previous)) return;
  const previousIndex = new Map(
    previous.members.map((member, index) => [instanceIdentity(member), index])
  );
  volume.members.forEach((member, index) => {
    const from = previousIndex.get(instanceIdentity(member));
    if (from !== undefined) copyMember(volume, index, previous, from);
  });
}

/**
 * Allocates the volume a planned image collection fills. With `previous`,
 * slices already decoded there are copied across when the slice shape and
 * element type are unchanged.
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
    reconstruction: layout.reconstruction,
    warnings,
    data: new layout.bufferType(columns * rows * slices * samplesPerPixel),
    loaded: new Uint8Array(slices),
  });
  if (previous) copyDecoded(volume, previous);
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

/** Per-component [min, max] over the loaded slices; empty when none are. */
export function loadedRange(volume: Volume) {
  const length = sliceLength(volume);
  const ranges: Array<[number, number]> = [];
  for (const { first, end } of loadedRuns(volume.loaded)) {
    const samples = volume.data.subarray(first * length, end * length);
    componentRanges(samples, volume.components).forEach(([min, max], index) => {
      const current = ranges[index] ?? [min, max];
      ranges[index] = [Math.min(current[0], min), Math.max(current[1], max)];
    });
  }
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
