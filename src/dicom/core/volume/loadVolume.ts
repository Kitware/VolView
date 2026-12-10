import type { DicomRuntime } from '../runtime/createDicomRuntime';
import type { Instance } from '../instance/readInstance';
import { groupBy } from '../collections/groupBy';
import { getDatasetTag } from '../metadata/datasetAccess';
import { Tags } from '../metadata/dicomTags';
import {
  abortError,
  ensureError,
  highest,
  linkedController,
  lowest,
  nextTask,
  type Awaitable,
} from '../utils';
import { readCovering, readRetrying, retryMayHelp } from '../source/byteSource';
import { planDecode, type DecoderTable } from '../pixels/decoderTable';
import type { DecodedPixels, DecodeUnit } from '../pixels/pixelDecoder';
import {
  getPixelFormat,
  type VolumeBuffer,
  type VolumeBufferConstructor,
} from './pixelFormat';
import {
  allLoaded,
  anyLoaded,
  componentRanges,
  memberLoaded,
  memberSpan,
  recordLoaded,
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
  /**
   * Read before every read and decode; defaults to the middle slice. One that
   * throws leaves the order where it last pointed.
   */
  focus?: () => number;
  /** Milliseconds, for pacing decodes; defaults to performance.now. */
  now?: () => number;
  /** Milliseconds to wait before retry `retry` of a read, the first being 1. */
  retryDelay?: (retry: number) => number;
};

/** How long decodes may run in one task before the page gets a turn. */
const DECODE_TURN_MS = 30;

/** A planned unit placed in the volume: its frames fill slices from `slot`. */
type Unit = DecodeUnit & Readonly<{ member: number; slot: number }>;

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

/**
 * What messages call an instance: the file or URL it was read from, else its
 * SOP Instance UID.
 */
export const instanceName = ({ source, dataset }: Instance) => {
  const name = source.name || getDatasetTag(dataset, Tags.SOPInstanceUID);
  return `File ${name ?? 'without SOP Instance UID'}`;
};

/** The load error of an instance that has no decode plan, naming its file. */
export const cannotDecode = (instance: Instance, cause: Error) =>
  new Error(`${instanceName(instance)} cannot be decoded: ${cause.message}`, {
    cause,
  });

/** What messages call a member of the volume. */
const memberName = (volume: Volume, member: number) =>
  instanceName(volume.members[member]);

/** A run of an instance's frames, numbered from 1 as DICOM does, as messages name it. */
export const frameRunName = (
  instance: Instance,
  firstFrame: number,
  frames: number
) =>
  frames === 1
    ? `${instanceName(instance)}, frame ${firstFrame + 1}`
    : `${instanceName(instance)}, frames ${firstFrame + 1} to ${firstFrame + frames}`;

type FrameRun = Pick<Unit, 'member' | 'firstFrame' | 'frames'>;

/** The member, or the run of its frames, a message is about. */
const framesName = (
  volume: Volume,
  { member, firstFrame, frames }: FrameRun
) => {
  const { first, end } = memberSpan(volume, member);
  if (frames === end - first) return memberName(volume, member);
  return frameRunName(volume.members[member], firstFrame, frames);
};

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

/**
 * A read or decode failure naming what it lost, with the thrown value as
 * `cause`, saying how often it was tried when that was more than once.
 */
export const unitFailure = (
  where: string,
  stage: 'read' | 'decoded',
  cause: unknown,
  attempts = 1
) => {
  const culprit = stage === 'read' ? 'source' : 'decoder';
  const detail =
    (cause instanceof Error && cause.message) ||
    `the ${culprit} failed without a message`;
  const tried = attempts > 1 ? ` after ${attempts} attempts` : '';
  return new Error(`${where} could not be ${stage}: ${detail}${tried}`, {
    cause,
  });
};

/** The lowest and highest sample of frame `frame` of `data`, every component together. */
const frameRange = (
  data: DecodedPixels['data'],
  frame: number,
  length: number
) => {
  const [[min, max]] = componentRanges(
    data.subarray(frame * length, (frame + 1) * length),
    1
  );
  return { min, max };
};

/** The samples of the volume's buffer that hold `unit`'s slices. */
const unitSamples = (volume: Volume, unit: Unit) =>
  volume.data.subarray(
    sliceLength(volume) * unit.slot,
    sliceLength(volume) * (unit.slot + unit.frames)
  );

/**
 * Validates decoded pixels and writes them into the buffer, unless the
 * decoder wrote them there. A unit cut short decodes fewer frames than it
 * covers, and the rest fail.
 */
function write(volume: Volume, unit: Unit, pixels: DecodedPixels) {
  const { data, size, missing, frameRanges } = pixels;
  const frames =
    missing !== undefined && size[2] < unit.frames ? size[2] : unit.frames;
  const where = framesName(volume, { ...unit, frames });
  const length = sliceLength(volume);
  const offset = length * unit.slot;
  // A decoder writes the element type its plan was given, so values never convert.
  if (data.constructor !== volume.data.constructor)
    throw new Error(
      `${where} decoded to ${data.constructor.name} samples; the volume holds ${volume.data.constructor.name}`
    );
  assertUnitFits(pixels, volume, frames, where);
  const range = pixels.range ?? componentRanges(data, volume.components);
  const { dataset } = volume.members[unit.member];
  assertSamplesRepresentable(
    {
      min: lowest(range.map(([min]) => min)),
      max: highest(range.map(([, max]) => max)),
    },
    volume.data,
    {
      where,
      frames: () =>
        Array.from({ length: frames }, (_, index) => ({
          range: frameRanges
            ? { min: frameRanges[index][0], max: frameRanges[index][1] }
            : frameRange(data, index, length),
          rescale: getPixelFormat(dataset, unit.firstFrame + index),
        })),
    }
  );
  if (data.buffer !== volume.data.buffer) volume.data.set(data, offset);
  else if (
    data.byteOffset !==
    volume.data.byteOffset + offset * data.BYTES_PER_ELEMENT
  )
    throw new Error(
      `${where} was decoded into the volume's buffer at element ${(data.byteOffset - volume.data.byteOffset) / data.BYTES_PER_ELEMENT}; its slices start at element ${offset}`
    );
  const loaded: VolumeUpdate = {
    slot: unit.slot,
    extent: sliceExtent(volume, unit.slot, unit.slot + frames - 1),
    range: storedRange(volume, range),
  };
  if (frames === unit.frames) return [loaded];
  const lost = framesName(volume, {
    member: unit.member,
    firstFrame: unit.firstFrame + frames,
    frames: unit.frames - frames,
  });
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

function planMember(volume: Volume, member: number, decoders: DecoderTable) {
  const instance = volume.members[member];
  const { first } = memberSpan(volume, member);
  const target = volume.data.constructor as VolumeBufferConstructor;
  const planned = planDecode(decoders, instance, target);
  if ('error' in planned) throw cannotDecode(instance, planned.error);
  return planned.units.map(
    (unit): Unit => ({ ...unit, member, slot: first + unit.firstFrame })
  );
}

/** Units still to load, in slice order, and failures known from headers alone. */
function planUnits(volume: Volume, decoders: DecoderTable) {
  const units: Unit[] = [];
  const failures: VolumeUpdate[] = [];
  volume.members.forEach((_, member) => {
    if (memberLoaded(volume, member)) return;
    const { first, end } = memberSpan(volume, member);
    try {
      planMember(volume, member, decoders).forEach((unit) => {
        if (!allLoaded(volume, unit.slot, unit.slot + unit.frames))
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
    recordLoaded(volume, update.extent[4], update.extent[5] + 1, update.range);
};

/** The middle slice, the default focus. */
export const middleSlot = (volume: Volume) =>
  Math.floor(volume.dimensions[2] / 2);

/**
 * `focus`, or where it last pointed when it throws: it reads application
 * state, and a load that stopped at a throw would never finish.
 */
function steadyFocus(focus: () => number, volume: Volume) {
  let last = middleSlot(volume);
  return () => {
    try {
      last = focus();
    } catch {
      // Slices load in a worse order rather than not at all.
    }
    return last;
  };
}

type Loader = {
  volume: Volume;
  runtime: LoadVolumeOptions['runtime'];
  stopped: AbortSignal;
  focus: () => number;
  now: () => number;
  retryDelay: LoadVolumeOptions['retryDelay'];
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
function createLoader({
  volume,
  runtime,
  stopped,
  focus,
  now,
  retryDelay,
}: Loader) {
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
  /** What stopped the loader starting work, which a stall would hide. */
  let broken: { error: unknown } | undefined;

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
  const unitName = (unit: Unit) => framesName(volume, unit);
  const sourceOf = (unit: Unit) => volume.members[unit.member].source;
  const rangeSupport = (unit: Unit) =>
    sourceOf(unit).rangeSupport?.() ?? 'honored';

  const bytesKey = ({ member, range }: Unit) =>
    `${member}:${range?.start}:${range?.end}`;
  const byBytes = groupBy(
    units.map((_, index) => index),
    (index) => bytesKey(units[index])
  );
  // Units of a member over the same bytes come from one read. A server that
  // ignores Range would resend the file for every unit, so then the remaining
  // ranged units of that member do too.
  const batchOf = (index: number) => {
    const unit = units[index];
    const ignored =
      unit.range?.end !== undefined && rangeSupport(unit) === 'ignored';
    const candidates = ignored
      ? unitsOf(unit.member).filter(
          (other) => units[other].range?.end !== undefined
        )
      : (byBytes.get(bytesKey(unit)) ?? []);
    return candidates.filter((other) => other === index || waiting.has(other));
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
  // A probe has had its retries, so the units it held fail with it.
  const lostWithProbe = (member: number) => {
    const lost = held.get(member) ?? [];
    held.delete(member);
    return lost;
  };

  /** Reads that failed in a way a retry may fix since the last that succeeded. */
  let lostInARow = 0;
  // Once a full wave of reads has failed so, the host is likely down or
  // refusing, and retrying every later read would only delay the notice.
  // Reads already waiting to ask again still do.
  const givenUp = () =>
    lostInARow >= Math.min(runtime.readConcurrency, units.length);

  // A read that fails in a way asking again may fix is retried, holding its
  // place among the reads, so a server shedding load gets fewer requests.
  // `tried` counts the attempts made, for the failure to report.
  const readUnits = (batch: Unit[], tried: { attempts: number }) =>
    readRetrying(
      (attempt) => {
        tried.attempts = attempt;
        return readCovering(
          sourceOf(batch[0]),
          stopped,
          batch.map(({ range }) => range)
        );
      },
      {
        signal: stopped,
        retryDelay,
        shouldRetry: (error) => retryMayHelp(error) && !givenUp(),
      }
    );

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
    const tried = { attempts: 0 };
    readUnits(
      batch.map((each) => units[each]),
      tried
    )
      .then(
        (bytes) => {
          lostInARow = 0;
          batch.forEach((each, position) => {
            readBytesOf.set(each, bytes[position]);
            ready.add(each);
          });
        },
        (error) => {
          if (retryMayHelp(error)) lostInARow += 1;
          const lost = [...batch, ...(probe ? lostWithProbe(unit.member) : [])]
            .map((each) => units[each])
            .sort((left, right) => left.slot - right.slot);
          const where =
            lost.length > 1 ? memberName(volume, unit.member) : unitName(unit);
          const cause = unitFailure(where, 'read', error, tried.attempts);
          adjacentRuns(lost).forEach((run) => settle(failed(run, cause)));
        }
      )
      .finally(() => {
        if (probe) release(unit.member);
        reading -= 1;
        pump();
      });
  };

  // A unit decoded in place that fails leaves its slices as it found them, empty.
  const written = (
    unit: Unit,
    pixels: DecodedPixels,
    into: VolumeBuffer | undefined
  ) => {
    try {
      return write(volume, unit, pixels);
    } catch (error) {
      into?.fill(0);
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
    // The unit's slices, when none is loaded: then a failed decode can clear them.
    let into: VolumeBuffer | undefined;
    const go = (): Awaitable<DecodedPixels> => {
      const wait = turn();
      if (wait) return wait.then(go);
      stopped.throwIfAborted();
      into = anyLoaded(volume, unit.slot, unit.slot + unit.frames)
        ? undefined
        : unitSamples(volume, unit);
      return unit.decode(bytes, stopped, into);
    };
    Promise.resolve()
      .then(go)
      .then(
        (pixels) => (stopped.aborted ? [] : written(unit, pixels, into)),
        (error) => {
          into?.fill(0);
          return [
            failed([unit], unitFailure(unitName(unit), 'decoded', error)),
          ];
        }
      )
      .then((settled) => {
        decoding -= 1;
        settled.forEach(settle);
        pump();
      });
  };

  // Focus is asked only when a queue has a unit to take: it can read app state.
  const nextDecode = () =>
    !stopped.aborted && ready.size > 0 && decoding < runtime.decodeConcurrency
      ? ready.take(focus())
      : undefined;
  const nextRead = () =>
    !stopped.aborted &&
    waiting.size > 0 &&
    reading + ready.size < runtime.readConcurrency
      ? waiting.take(focus())
      : undefined;

  // Called from settling reads and decodes, where a throw would only reject
  // a promise nobody holds and leave the load waiting forever.
  function pump() {
    try {
      for (let index = nextDecode(); index !== undefined; index = nextDecode())
        startDecode(index);
      for (let index = nextRead(); index !== undefined; index = nextRead())
        startRead(index);
    } catch (error) {
      broken ??= { error };
    }
    notify();
  }

  const done = () => waiting.size + ready.size + reading + decoding === 0;

  return { start: pump, updates, changed, done, broken: () => broken };
}

/**
 * Decodes the slices not yet loaded, the focused slot first and then coarse
 * to fine, writing each into the volume's buffer as it decodes and marking it
 * loaded as its update is yielded. Each instance loads in the units its
 * transfer syntax's decoder in the runtime's table plans; a decoder that
 * declines fails the instance. Reads run ahead of decoding in the same
 * order. A read that fails in a way asking again may fix, such as a network
 * error or a 503, is tried up to three times in all, with a pause between.
 * Once as many reads in a row as run at once have failed so, later reads are
 * tried once until one succeeds. A failed unit yields an error update and
 * loading goes on, so every slice is either loaded or failed once the
 * iteration returns. Should the loader
 * itself fail, the iteration throws after the updates it holds.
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
    retryDelay,
  }: LoadVolumeOptions
) {
  const { controller, release } = linkedController(signal, runtime.signal);
  const stopped = controller.signal;
  const loader = createLoader({
    volume,
    runtime,
    stopped,
    focus: steadyFocus(focus, volume),
    now,
    retryDelay,
  });
  loader.start();
  try {
    for (;;) {
      const next = stopped.aborted ? undefined : loader.updates.shift();
      const broken = loader.broken();
      if (next) {
        markLoaded(volume, next);
        yield next;
      } else if (stopped.aborted) return;
      else if (broken) throw broken.error;
      else if (loader.done()) return;
      else await loader.changed();
    }
  } finally {
    controller.abort(abortError('DICOM volume loading stopped'));
    release();
  }
}
