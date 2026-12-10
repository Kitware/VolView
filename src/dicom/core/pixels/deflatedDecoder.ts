import { volumeBufferName } from '../volume/pixelFormat';
import {
  frameFormats,
  nativeCapability,
  type DecodeNativeFramesJob,
} from './nativeFrame';
import { frameCount, type PixelDecoder } from './pixelDecoder';

// The job loads dcmjs to inflate, so the page imports it only when a
// deflated file is decoded without a worker.
const decodeDeflatedLazily: DecodeNativeFramesJob = async (job) =>
  (await import('./deflatedJob')).decodeDeflatedJob(job);

/**
 * Decodes a deflated instance as one unit of every frame through
 * `decodeDeflated`, since nothing in a deflated file can be read by range.
 */
export const createDeflatedDecoder = (
  decodeDeflated: DecodeNativeFramesJob = decodeDeflatedLazily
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
