import { readDicomHeader } from '../header/readDicomHeader';
import { inflateDataSet } from '../metadata/dcmjsParser';
import type { Awaitable } from '../utils';
import { volumeBufferName, volumeBufferType } from '../volume/pixelFormat';
import { sampledPhotometric } from './frameIndex';
import {
  decodeNativeFrames,
  frameFormats,
  nativeCapability,
  type NativeFramesJob,
} from './nativeFrame';
import {
  frameCount,
  type DecodedPixels,
  type PixelDecoder,
} from './pixelDecoder';

const streamOf = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });

/** The Pixel Data value of an inflated data set, which is Explicit VR Little Endian. */
async function inflatedPixelData(dataSet: Uint8Array) {
  const { pixelData } = await readDicomHeader(streamOf(dataSet));
  if (!pixelData || pixelData.length === undefined)
    throw new Error('The inflated data set holds no native Pixel Data');
  return dataSet.subarray(
    pixelData.valueOffset,
    pixelData.valueOffset + pixelData.length
  );
}

/**
 * Inflates the Deflated Explicit VR Little Endian file `value` whole, then
 * decodes its frames as native ones.
 */
export async function decodeDeflatedJob({
  value,
  formats,
  frameCount: frames,
  target,
}: NativeFramesJob) {
  const pixels = await inflatedPixelData(inflateDataSet(value));
  // Whether YBR_FULL_422 holds full samples shows only once inflated.
  const stored = formats.map((format) => ({
    ...format,
    photometricInterpretation: sampledPhotometric(
      format.photometricInterpretation,
      format,
      frames,
      pixels.length
    ),
  }));
  return decodeNativeFrames(pixels, stored, volumeBufferType(target), frames);
}

type DecodeDeflated = (
  job: NativeFramesJob,
  signal: AbortSignal
) => Awaitable<DecodedPixels>;

/**
 * Decodes a deflated instance as one unit of every frame through
 * `decodeDeflated`, since nothing in a deflated file can be read by range.
 */
export const createDeflatedDecoder = (
  decodeDeflated: DecodeDeflated = decodeDeflatedJob
): PixelDecoder => ({
  name: 'Deflated',
  plan: (instance, Target) => {
    const capability = nativeCapability(instance, true);
    if (capability.kind === 'declined') return { declined: capability.reason };
    const frames = frameCount(instance.dataset);
    const formats = frameFormats(capability.format, instance.dataset, frames);
    return [
      {
        firstFrame: 0,
        frames,
        decode: (bytes, signal) =>
          decodeDeflated(
            {
              value: bytes,
              formats,
              frameCount: frames,
              target: volumeBufferName(Target),
            },
            signal
          ),
      },
    ];
  },
});
