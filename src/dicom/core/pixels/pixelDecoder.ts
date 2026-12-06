import type { Instance } from '../instance/readInstance';
import type { ByteRange } from '../source/byteSource';
import type { DicomDataset } from '../metadata/dicomDataset';
import { getDatasetTag } from '../metadata/datasetAccess';
import { Tags } from '../metadata/dicomTags';
import { numberOr, type Awaitable } from '../utils';
import type { VolumeBufferConstructor } from '../volume/pixelFormat';

/** Samples for `size[2]` consecutive frames, interleaved by component. */
export type DecodedPixels = Readonly<{
  data: ArrayLike<number>;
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
   * The returned pixels belong to the caller. `bytes` may view a buffer other
   * units share, so transfer it only when it spans its whole buffer.
   */
  decode: (bytes: Uint8Array, signal: AbortSignal) => Awaitable<DecodedPixels>;
}>;

export type PixelDecoder = Readonly<{
  name: string;
  /**
   * From the header alone: the units this decoder loads `instance` in, or why
   * it declines. `target` is the element type the samples are written into.
   */
  plan: (
    instance: Instance,
    target: VolumeBufferConstructor
  ) => DecodeUnit[] | Readonly<{ declined: string }>;
}>;

export type WholeInstanceDecode = (
  request: Readonly<{ instance: Instance; bytes: Uint8Array }>,
  signal: AbortSignal
) => Awaitable<DecodedPixels>;

// Some writers emit Number of Frames 0 on a single-frame instance.
export const frameCount = (dataset: DicomDataset) => {
  const declared = numberOr(getDatasetTag(dataset, Tags.NumberOfFrames), 1);
  return Number.isSafeInteger(declared) && declared > 0 ? declared : 1;
};

/** A decoder that reads and decodes every instance whole. */
export const wholeInstanceDecoder = (
  name: string,
  decode: WholeInstanceDecode
): PixelDecoder => ({
  name,
  plan: (instance) => [
    {
      firstFrame: 0,
      frames: frameCount(instance.dataset),
      decode: (bytes, signal) => decode({ instance, bytes }, signal),
    },
  ],
});
