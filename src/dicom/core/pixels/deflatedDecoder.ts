import { readDicomHeader } from '../header/readDicomHeader';
import { inflateDataSet } from '../metadata/dcmjsParser';
import { EXPLICIT_VR_LITTLE_ENDIAN } from '../metadata/dicomLayout';
import { storedPhotometric } from './frameIndex';
import {
  decodeNativeFrames,
  frameFormats,
  nativeCapability,
} from './nativeFrame';
import { frameCount, type PixelDecoder } from './pixelDecoder';

const streamOf = (bytes: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });

/** The Pixel Data of an inflated data set, which is Explicit VR Little Endian. */
async function inflatedPixelData(dataSet: Uint8Array) {
  const { pixelData } = await readDicomHeader(streamOf(dataSet));
  if (!pixelData || pixelData.length === undefined)
    throw new Error('The inflated data set holds no native Pixel Data');
  return {
    pixelData,
    value: dataSet.subarray(
      pixelData.valueOffset,
      pixelData.valueOffset + pixelData.length
    ),
  };
}

/**
 * Inflates a Deflated Explicit VR Little Endian file whole, on the calling
 * thread, then decodes its frames as native ones. Nothing in a deflated file
 * can be read by range.
 */
export const deflatedDecoder: PixelDecoder = {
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
        decode: async (bytes) => {
          const { pixelData, value } = await inflatedPixelData(
            inflateDataSet(bytes)
          );
          // Whether YBR_FULL_422 holds full samples shows only once inflated.
          const photometricInterpretation = storedPhotometric({
            ...instance,
            transferSyntaxUid: EXPLICIT_VR_LITTLE_ENDIAN,
            pixelData,
          });
          return decodeNativeFrames(
            value,
            formats.map((format) => ({ ...format, photometricInterpretation })),
            Target,
            frames
          );
        },
      },
    ];
  },
};
