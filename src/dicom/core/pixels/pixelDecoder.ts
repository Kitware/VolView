import type { Instance } from '../instance/readInstance';
import type { ByteRange } from '../source/byteSource';
import type { DicomDataset } from '../metadata/dicomDataset';
import { datasetNumber } from '../metadata/datasetAccess';
import { Tags } from '../metadata/dicomTags';
import type { Awaitable } from '../utils';
import type {
  VolumeBuffer,
  VolumeBufferConstructor,
} from '../volume/pixelFormat';

/**
 * Samples for `size[2]` consecutive frames, interleaved by component, in the
 * element type the unit's plan was given.
 */
export type DecodedPixels = Readonly<{
  data: VolumeBuffer;
  /** Columns, rows, frames. */
  size: readonly [number, number, number];
  components: number;
  /**
   * Each component's [min, max] before conversion into `data`'s element
   * type; computed from `data` when absent.
   */
  range?: ReadonlyArray<readonly [number, number]>;
  /** Each frame's [min, max] over every component, as `range` measures it. */
  frameRanges?: ReadonlyArray<readonly [number, number]>;
  /** Why the unit's frames past `size[2]` are absent, when its bytes ran out first. */
  missing?: Error;
}>;

/** One read and one decode. A whole instance is a unit covering every frame. */
export type DecodeUnit = Readonly<{
  firstFrame: number;
  frames: number;
  /** Bytes of the instance's source to read; absent for all of them. */
  range?: ByteRange;
  /**
   * The returned pixels belong to the caller. The units of one read all view
   * the same buffer, so only a decoder whose plan is a single unit may
   * transfer `bytes`.
   *
   * `into`, when given, holds exactly this unit's frames in the volume's
   * element type. A decoder that decodes on the calling thread may write
   * there and return `data` viewing it from its first element; any other
   * returns a buffer of its own. A decode that throws may already have
   * written to `into`.
   */
  decode: (
    bytes: Uint8Array,
    signal: AbortSignal,
    into?: VolumeBuffer
  ) => Awaitable<DecodedPixels>;
}>;

export type PlanOptions = Readonly<{
  /**
   * The most frames a unit holds, where the decoder can read and decode its
   * frames apart. Frames that share bytes stay one unit whatever it says.
   */
  framesPerUnit?: number;
}>;

export type PixelDecoder = Readonly<{
  name: string;
  /**
   * From the header alone: the units this decoder loads `instance` in, or why
   * it declines. `target` is the element type the samples are written into.
   */
  plan: (
    instance: Instance,
    target: VolumeBufferConstructor,
    options?: PlanOptions
  ) => DecodeUnit[] | Readonly<{ declined: string }>;
}>;

// Some writers emit Number of Frames 0 on a single-frame instance.
export const frameCount = (dataset: DicomDataset) => {
  const declared = datasetNumber(dataset, Tags.NumberOfFrames, 1);
  return Number.isSafeInteger(declared) && declared > 0 ? declared : 1;
};
