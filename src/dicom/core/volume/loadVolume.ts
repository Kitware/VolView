import type { DicomRuntime } from '../runtime/createDicomRuntime';
import { groupBy } from '../collections/groupBy';
import { getDatasetTag } from '../metadata/datasetAccess';
import { Tags } from '../metadata/dicomTags';
import {
  abortError,
  linkedController,
  nextTask,
  type Awaitable,
} from '../utils';
import { readBytes } from '../source/byteSource';
import { planDecode, type DecoderTable } from '../pixels/decoderTable';
import type { DecodedPixels, DecodeUnit } from '../pixels/pixelDecoder';
import { getPixelFormat, type VolumeBufferConstructor } from './pixelFormat';
import {
  componentRanges,
  memberSpan,
  sliceLength,
  type Volume,
} from './allocateVolume';
import { assertSamplesRepresentable, assertUnitFits } from './pixelValidation';
import { createLoadQueue } from './slotOrder';

/** [xMin, xMax, yMin, yMax, zMin, zMax], inclusive, as vtk.js extents are. */
export type Extent = [number, number, number, number, number, number];

/**
 * A decoded unit, or a failed one. A failure's extent spans the slices it
 * leaves unloaded; slices inside it that loaded earlier stay loaded.
 */
export type VolumeUpdate =
  | { slot: number; extent: Extent; range: Array<[number, number]> }
  | { slot: number; extent: Extent; error: Error };

export type LoadVolumeOptions = {
  runtime: Pick<
    DicomRuntime,
    'decoders' | 'decodeConcurrency' | 'readConcurrency' | 'signal'
  >;
  signal: AbortSignal;
  /** Read before every read and decode; defaults to the middle slice. */
  focus?: () => number;
  /** Milliseconds, for pacing decodes; defaults to performance.now. */
  now?: () => number;
};

/** How long decodes may run in one task before the page gets a turn. */
const DECODE_TURN_MS = 30;

/** A planned unit placed in the volume: its frames fill slices from `slot`. */
type Unit = DecodeUnit & Readonly<{ member: number; slot: number }>;

const ensureError = (error: unknown) =>
  error instanceof Error ? error : new Error(String(error));

// Reduced rather than spread: a batch can hold more units than a call takes arguments.
const lowest = (values: readonly number[]) =>
  values.reduce((low, value) => Math.min(low, value), Infinity);
const highest = (values: readonly number[]) =>
  values.reduce((high, value) => Math.max(high, value), -Infinity);

const sliceExtent = (volume: Volume, first: number, last: number): Extent => [
  0,
  volume.dimensions[0] - 1,
  0,
  volume.dimensions[1] - 1,
  first,
  last,
];

const failure = (
  volume: Volume,
  first: number,
  last: number,
  error: unknown
): VolumeUpdate => ({
  slot: first,
  extent: sliceExtent(volume, first, last),
  error: ensureError(error),
});

const lastSlice = (unit: Unit) => unit.slot + unit.frames - 1;

const memberName = (volume: Volume, member: number) => {
  const sop = getDatasetTag(
    volume.members[member].dataset,
    Tags.SOPInstanceUID
  );
  return `File ${sop ?? 'without SOP Instance UID'} (member ${member})`;
};

/** The member, or the run of its frames numbered from 1 as DICOM does, a message is about. */
const framesName = (
  volume: Volume,
  member: number,
  firstFrame: number,
  frames: number
) => {
  const name = memberName(volume, member);
  const { first, end } = memberSpan(volume, member);
  if (frames === end - first) return name;
  return frames === 1
    ? `${name}, frame ${firstFrame + 1}`
    : `${name}, frames ${firstFrame + 1} to ${firstFrame + frames}`;
};

const unitName = (volume: Volume, unit: Unit) =>
  framesName(volume, unit.member, unit.firstFrame, unit.frames);

/** A Float32 volume holds rounded values, so the range it reports is rounded too. */
const storedRange = (
  volume: Volume,
  range: ReadonlyArray<readonly [number, number]>
) => {
  const stored = volume.data instanceof Float32Array ? Math.fround : Number;
  return range.map(([min, max]): [number, number] => [
    stored(min),
    stored(max),
  ]);
};

/** A read or decode failure naming what it lost, with the thrown value as `cause`. */
const unitFailure = (
  where: string,
  stage: 'read' | 'decoded',
  cause: unknown
) => {
  const culprit = stage === 'read' ? 'source' : 'decoder';
  const detail =
    (cause instanceof Error && cause.message) ||
    `the ${culprit} failed without a message`;
  return new Error(`${where} could not be ${stage}: ${detail}`, { cause });
};

/** The lowest and highest sample of frame `frame` of `data`, every component together. */
const frameRange = (data: ArrayLike<number>, frame: number, length: number) => {
  let min = Infinity;
  let max = -Infinity;
  for (let index = frame * length; index < (frame + 1) * length; index += 1) {
    const value = data[index];
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return { min, max };
};

/**
 * Validates decoded pixels and writes them into the buffer. A unit cut short
 * decodes fewer frames than it covers, and the rest fail.
 */
function write(volume: Volume, unit: Unit, pixels: DecodedPixels) {
  const { data, size, components, missing, frameRanges } = pixels;
  const frames =
    missing !== undefined && size[2] < unit.frames ? size[2] : unit.frames;
  const where = framesName(volume, unit.member, unit.firstFrame, frames);
  assertUnitFits(
    { size, components, samples: data.length },
    {
      dims: volume.dimensions,
      components: volume.components,
      frames,
      multiFile: volume.members.length > 1,
    },
    where
  );
  const range = pixels.range ?? componentRanges(data, volume.components);
  const { dataset } = volume.members[unit.member];
  assertSamplesRepresentable(
    data,
    {
      min: Math.min(...range.map(([min]) => min)),
      max: Math.max(...range.map(([, max]) => max)),
    },
    volume.data,
    {
      where,
      frames: () =>
        Array.from({ length: frames }, (_, index) => ({
          range: frameRanges
            ? { min: frameRanges[index][0], max: frameRanges[index][1] }
            : frameRange(data, index, sliceLength(volume)),
          rescale: getPixelFormat(dataset, unit.firstFrame + index),
        })),
    }
  );
  volume.data.set(data, sliceLength(volume) * unit.slot);
  const loaded: VolumeUpdate = {
    slot: unit.slot,
    extent: sliceExtent(volume, unit.slot, unit.slot + frames - 1),
    range: storedRange(volume, range),
  };
  if (frames === unit.frames) return [loaded];
  const lost = framesName(
    volume,
    unit.member,
    unit.firstFrame + frames,
    unit.frames - frames
  );
  return [
    loaded,
    failure(
      volume,
      unit.slot + frames,
      lastSlice(unit),
      unitFailure(lost, 'decoded', missing)
    ),
  ];
}

const unloaded = (volume: Volume, first: number, end: number) =>
  volume.loaded.subarray(first, end).includes(0);

function planMember(volume: Volume, member: number, decoders: DecoderTable) {
  const instance = volume.members[member];
  const { first } = memberSpan(volume, member);
  const target = volume.data.constructor as VolumeBufferConstructor;
  const planned = planDecode(decoders, instance, target);
  if ('error' in planned)
    throw new Error(
      `${memberName(volume, member)} cannot be decoded: ${planned.error.message}`,
      { cause: planned.error }
    );
  return planned.units.map(
    (unit): Unit => ({ ...unit, member, slot: first + unit.firstFrame })
  );
}

/** Units still to load, in slice order, and failures known from headers alone. */
function planUnits(volume: Volume, decoders: DecoderTable) {
  const units: Unit[] = [];
  const failures: VolumeUpdate[] = [];
  volume.members.forEach((_, member) => {
    const { first, end } = memberSpan(volume, member);
    if (!unloaded(volume, first, end)) return;
    try {
      planMember(volume, member, decoders).forEach((unit) => {
        if (unloaded(volume, unit.slot, unit.slot + unit.frames))
          units.push(unit);
      });
    } catch (error) {
      failures.push(failure(volume, first, end - 1, error));
    }
  });
  return { units, failures };
}

// A decoded unit's extent spans exactly the slices it wrote.
const markLoaded = (volume: Volume, update: VolumeUpdate) => {
  if ('range' in update)
    volume.loaded.fill(1, update.extent[4], update.extent[5] + 1);
};

/** The middle slice, the default focus. */
export const middleSlot = (volume: Volume) =>
  Math.floor(volume.dimensions[2] / 2);

type Loader = {
  volume: Volume;
  runtime: LoadVolumeOptions['runtime'];
  stopped: AbortSignal;
  focus: () => number;
  now: () => number;
};

// A batch leaves out units already read, so it fails as runs of adjacent units.
const adjacentRuns = (batch: Unit[]) =>
  batch.reduce<Unit[][]>((runs, unit) => {
    const run = runs.at(-1);
    const last = run?.at(-1);
    if (
      run !== undefined &&
      last !== undefined &&
      lastSlice(last) + 1 === unit.slot
    )
      run.push(unit);
    else runs.push([unit]);
    return runs;
  }, []);

/**
 * Starts reads and decodes whenever one settles: decodes first, up to the
 * decode concurrency, then reads while fewer than the read concurrency are
 * being read or wait to decode. A decoded unit is written at once, so decoding
 * never waits for the consumer.
 */
function createLoader({ volume, runtime, stopped, focus, now }: Loader) {
  const { units, failures } = planUnits(volume, runtime.decoders);
  const byMember = groupBy(
    units.map((_, index) => index),
    (index) => units[index].member
  );
  const unitsOf = (member: number) => byMember.get(member) ?? [];
  const waiting = createLoadQueue(units);
  units.forEach((_, index) => waiting.add(index));
  const ready = createLoadQueue(units);
  const readBytesOf = new Map<number, Uint8Array>();
  /** Units held back while their member's first read shows whether it honors ranges. */
  const held = new Map<number, number[]>();
  const updates = [...failures];
  let reading = 0;
  let decoding = 0;
  let wake: (() => void) | undefined;

  const notify = () => {
    wake?.();
    wake = undefined;
  };
  const changed = () =>
    new Promise<void>((resolve) => {
      wake = resolve;
    });
  stopped.addEventListener('abort', notify, { once: true });

  const settle = (update: VolumeUpdate) => {
    if (!stopped.aborted) updates.push(update);
    notify();
  };
  const failed = (lost: Unit[], error: unknown) =>
    failure(volume, lost[0].slot, lastSlice(lost[lost.length - 1]), error);
  const sourceOf = (unit: Unit) => volume.members[unit.member].source;
  const rangeSupport = (unit: Unit) =>
    sourceOf(unit).rangeSupport?.() ?? 'honored';

  const sameBytes = (unit: Unit, other: Unit) =>
    unit.range?.start === other.range?.start &&
    unit.range?.end === other.range?.end;
  // Units of a member over the same bytes come from one read. A server that
  // ignores Range would resend the file for every unit, so then the remaining
  // ranged units of that member do too.
  const batchOf = (index: number) => {
    const unit = units[index];
    const ignored =
      unit.range?.end !== undefined && rangeSupport(unit) === 'ignored';
    return unitsOf(unit.member).filter(
      (other) =>
        other === index ||
        (waiting.has(other) &&
          (ignored
            ? units[other].range?.end !== undefined
            : sameBytes(unit, units[other])))
    );
  };

  const holdBack = (member: number) => {
    const others = unitsOf(member).filter((index) => waiting.has(index));
    others.forEach(waiting.remove);
    held.set(member, others);
  };
  const release = (member: number) => {
    held.get(member)?.forEach(waiting.add);
    held.delete(member);
  };

  const readUnits = async (batch: Unit[]) => {
    const [first] = batch;
    if (batch.every((unit) => sameBytes(unit, first))) {
      const bytes = await readBytes(sourceOf(first), stopped, first.range);
      return batch.map(() => bytes);
    }
    const start = lowest(batch.map((unit) => unit.range!.start));
    const end = highest(batch.map((unit) => unit.range!.end!));
    const bytes = await readBytes(sourceOf(first), stopped, { start, end });
    return batch.map(({ range }) =>
      bytes.subarray(range!.start - start, range!.end! - start)
    );
  };

  const startRead = (index: number) => {
    const unit = units[index];
    const batch = batchOf(index);
    batch.forEach(waiting.remove);
    const probe =
      unit.range !== undefined &&
      rangeSupport(unit) === 'unknown' &&
      unitsOf(unit.member).some((other) => waiting.has(other));
    if (probe) holdBack(unit.member);
    reading += 1;
    readUnits(batch.map((each) => units[each]))
      .then(
        (bytes) =>
          batch.forEach((each, position) => {
            readBytesOf.set(each, bytes[position]);
            ready.add(each);
          }),
        (error) => {
          const where =
            batch.length > 1
              ? memberName(volume, unit.member)
              : unitName(volume, unit);
          const cause = unitFailure(where, 'read', error);
          adjacentRuns(batch.map((each) => units[each])).forEach((run) =>
            settle(failed(run, cause))
          );
        }
      )
      .finally(() => {
        if (probe) release(unit.member);
        reading -= 1;
        pump();
      });
  };

  const written = (unit: Unit, pixels: DecodedPixels) => {
    try {
      return write(volume, unit, pixels);
    } catch (error) {
      return [failed([unit], error)];
    }
  };

  // Synchronous decodes settle in microtasks, so without a pause every unit
  // one read made ready would decode in a single task. Concurrent decodes
  // share one pause and check the turn again after it.
  let turnStart = now();
  let pause: Promise<void> | undefined;
  const turn = () =>
    now() - turnStart < DECODE_TURN_MS
      ? undefined
      : (pause ??= nextTask().then(() => {
          pause = undefined;
          turnStart = now();
        }));

  const startDecode = (index: number) => {
    const unit = units[index];
    const bytes = readBytesOf.get(index)!;
    readBytesOf.delete(index);
    decoding += 1;
    const go = (): Awaitable<DecodedPixels> => {
      const wait = turn();
      if (wait) return wait.then(go);
      stopped.throwIfAborted();
      return unit.decode(bytes, stopped);
    };
    Promise.resolve()
      .then(go)
      .then(
        (pixels) => (stopped.aborted ? [] : written(unit, pixels)),
        (error) => [
          failed([unit], unitFailure(unitName(volume, unit), 'decoded', error)),
        ]
      )
      .then((settled) => {
        decoding -= 1;
        settled.forEach(settle);
        pump();
      });
  };

  const nextDecode = () =>
    !stopped.aborted && decoding < runtime.decodeConcurrency
      ? ready.take(focus())
      : undefined;
  const nextRead = () =>
    !stopped.aborted && reading + ready.size < runtime.readConcurrency
      ? waiting.take(focus())
      : undefined;

  function pump() {
    for (let index = nextDecode(); index !== undefined; index = nextDecode())
      startDecode(index);
    for (let index = nextRead(); index !== undefined; index = nextRead())
      startRead(index);
    notify();
  }

  const done = () => waiting.size + ready.size + reading + decoding === 0;

  return { start: pump, updates, changed, done };
}

/**
 * Decodes the slices not yet loaded, the focused slot first and then coarse
 * to fine, writing each into the volume's buffer as it decodes and marking it
 * loaded as its update is yielded. Each instance loads in the units its
 * transfer syntax's decoder in the runtime's table plans; a decoder that
 * declines fails the instance. Reads run ahead of decoding in the same
 * order. A failed unit yields an error update and loading goes on.
 * Aborting `signal`, disposing the runtime or leaving the loop stops reads and
 * decodes; the iteration then returns rather than throwing, and yields
 * nothing more.
 */
export async function* loadVolume(
  volume: Volume,
  {
    runtime,
    signal,
    focus = () => middleSlot(volume),
    now = () => performance.now(),
  }: LoadVolumeOptions
) {
  const { controller, release } = linkedController(signal, runtime.signal);
  const stopped = controller.signal;
  const loader = createLoader({ volume, runtime, stopped, focus, now });
  loader.start();
  try {
    for (;;) {
      const next = stopped.aborted ? undefined : loader.updates.shift();
      if (next) {
        markLoaded(volume, next);
        yield next;
      } else if (stopped.aborted || loader.done()) return;
      else await loader.changed();
    }
  } finally {
    controller.abort(abortError('DICOM volume loading stopped'));
    release();
  }
}
