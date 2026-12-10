import {
  emptyRegistry,
  registerSeries,
  savedVolumeIndex,
  seriesBatches,
  type InstanceKey,
  type RegistryState,
} from '@/src/dicom/core/collections/instanceRegistry';
import { defaultDecoderTable } from '@/src/dicom/core/pixels/decoderTable';
import {
  frameCount,
  type DecodedPixels,
  type PixelDecoder,
} from '@/src/dicom/core/pixels/pixelDecoder';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import type { Awaitable } from '@/src/dicom/core/utils';
import { componentRanges } from '@/src/dicom/core/volume/allocateVolume';
import type { VolumeBufferConstructor } from '@/src/dicom/core/volume/pixelFormat';

export type WholeInstanceDecode = (
  request: Readonly<{ instance: Instance; bytes: Uint8Array }>,
  signal: AbortSignal
) => Awaitable<DecodedPixels>;

/**
 * `pixels` in samples of type `Target`, as a decoder writes them: ranged per
 * component and per frame before the values are stored, so values the
 * element type cannot hold still show.
 */
function storedAs(
  pixels: DecodedPixels,
  Target: VolumeBufferConstructor
): DecodedPixels {
  const { data, size, components } = pixels;
  if (data.constructor === Target) return pixels;
  const stored = new Target(data.length);
  stored.set(data);
  const frameLength = size[0] * size[1] * components;
  return {
    ...pixels,
    data: stored,
    range: pixels.range ?? componentRanges(data, components),
    frameRanges:
      pixels.frameRanges ??
      Array.from(
        { length: size[2] },
        (_, frame) =>
          componentRanges(
            data.subarray(frame * frameLength, (frame + 1) * frameLength),
            1
          )[0]
      ),
  };
}

/**
 * A decoder that reads and decodes every instance whole, storing what
 * `decode` returns in the element type its plan is given.
 */
export const wholeInstanceDecoder = (
  name: string,
  decode: WholeInstanceDecode
): PixelDecoder => ({
  name,
  plan: (instance, Target) => [
    {
      firstFrame: 0,
      frames: frameCount(instance.dataset),
      // A synchronous decode stays synchronous, as the native decoder's is.
      decode: (bytes, signal) => {
        const decoded = decode({ instance, bytes }, signal);
        return decoded instanceof Promise
          ? decoded.then((pixels) => storedAs(pixels, Target))
          : storedAs(decoded, Target);
      },
    },
  ],
});

/** Every transfer syntax with a decoder goes to `decoder`. */
export const singleDecoderTable = (decoder: PixelDecoder) =>
  defaultDecoderTable({
    native: decoder,
    deflated: decoder,
    htj2k: decoder,
    jpeg: decoder,
    jpeg2000: decoder,
    jpegLossless: decoder,
    jpegLs: decoder,
    rle: decoder,
  });

/**
 * registerSeries over each series of a batch, as the store's import does.
 * `savedVolumes` holds the members of each volume a restored session saved;
 * `staying` the identities whose registered copy loaded and is kept.
 */
export function registerInstances(
  state: RegistryState,
  batch: readonly Instance[],
  savedVolumes: readonly (readonly Instance[])[] = [],
  staying: ReadonlySet<InstanceKey> = new Set()
) {
  const registration = {
    savedVolumeOf: savedVolumeIndex(savedVolumes),
    staying,
  };
  const none: ReturnType<typeof registerSeries> = {
    state,
    updates: [],
    conflicting: [],
    enclosedSavedVolumes: [],
  };
  return [...seriesBatches(batch)].reduce((result, [seriesKey, instances]) => {
    const next = registerSeries(
      result.state,
      seriesKey,
      instances,
      registration
    );
    return {
      state: next.state,
      updates: [...result.updates, ...next.updates],
      conflicting: [...result.conflicting, ...next.conflicting],
      enclosedSavedVolumes: [
        ...result.enclosedSavedVolumes,
        ...next.enclosedSavedVolumes,
      ],
    };
  }, none);
}

/** The first collection planned from these members. */
export const plannedUpdate = (members: Instance[]) =>
  registerInstances(emptyRegistry, members).updates[0];

/** Runtime options that send every instance whole to `decode`. */
export const decodingWith = (decode: WholeInstanceDecode) => ({
  decoders: () =>
    singleDecoderTable(wholeInstanceDecoder('Test decoder', decode)),
});

/**
 * Runtime options that read the first byte of every instance as its one
 * frame, by range, and hand it to `decode`. A load asks each source whether
 * it honors ranges before its first read.
 */
export const decodingFirstByte = (
  decode: (bytes: Uint8Array) => Awaitable<DecodedPixels>
) => ({
  decoders: () =>
    singleDecoderTable({
      name: 'Ranged decoder',
      plan: () => [
        { firstFrame: 0, frames: 1, range: { start: 0, end: 1 }, decode },
      ],
    }),
});

/**
 * Lets pending reads and decodes run. setImmediate, not a timer, so it still
 * turns when a test has faked the timers.
 */
export const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Turns until `met` holds. */
export async function until(met: () => boolean) {
  while (!met()) await turn();
}
