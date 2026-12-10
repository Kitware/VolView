import {
  float32Holds,
  getBufferValueRange,
  type Rescale,
  type ValueRange,
} from './pixelFormat';
import type { DecodedPixels } from '../pixels/pixelDecoder';
import type { Volume } from './allocateVolume';

const UNCONVERTED =
  'Every file in a volume must decode to values its buffer can hold without conversion.';

export function assertSamplesRepresentable(
  range: ValueRange,
  buffer: ArrayBufferView,
  {
    where,
    frames,
  }: {
    where: string;
    /** Each frame's values and the calibration they went through; read only for Float32. */
    frames: () => ReadonlyArray<{ range: ValueRange; rescale: Rescale }>;
  }
) {
  const unheld =
    buffer instanceof Float32Array
      ? frames().find((frame) => !float32Holds(frame.range, frame.rescale))
      : undefined;
  if (unheld) {
    throw new Error(
      `${where} has pixel values the volume it belongs to cannot represent. ` +
        `Its pixel values run from ${unheld.range.min} to ${unheld.range.max} with a rescale slope of ${unheld.rescale.rescaleSlope}, ` +
        `but the volume's buffer is Float32Array, which would merge or round values of that size. ` +
        UNCONVERTED
    );
  }
  const bufferRange = getBufferValueRange(buffer);
  // A buffer with no enforceable range accepts everything.
  if (
    bufferRange &&
    !(range.min >= bufferRange.min && range.max <= bufferRange.max)
  ) {
    throw new Error(
      `${where} has pixel values the volume it belongs to cannot represent. ` +
        `Its pixel values run from ${range.min} to ${range.max}, but the volume's buffer is ` +
        `${buffer.constructor.name}, holding values from ${bufferRange.min} to ${bufferRange.max}. ` +
        UNCONVERTED
    );
  }
}

// One frame per file in a multi-file volume, or any run of a lone instance's
// frames. A decoded unit has to fill its slices exactly.
export function assertUnitFits(
  pixels: DecodedPixels,
  volume: Volume,
  frames: number,
  where: string
) {
  const { dimensions: dims, components } = volume;
  const [width, height, unitFrames] = pixels.size;
  const samples = pixels.data.length;
  const expected = width * height * unitFrames * pixels.components;
  if (samples !== expected)
    throw new Error(
      `${where} decoded ${samples} samples; expected ${expected}`
    );
  if (
    width !== dims[0] ||
    height !== dims[1] ||
    unitFrames !== frames ||
    pixels.components !== components
  ) {
    // A lone instance defines the volume it fails to fit, so advice about
    // agreeing with the other files only makes sense for a multi-file volume.
    const advice =
      volume.members.length > 1
        ? ' Every file in a volume must have the same Rows, Columns, and SamplesPerPixel.'
        : '';
    throw new Error(
      `${where} does not fit the volume it belongs to. ` +
        `It decoded to ${width}x${height}x${unitFrames} with ${pixels.components} component(s), ` +
        `but the volume has room for ${dims[0]}x${dims[1]}x${frames} with ${components} component(s).` +
        advice
    );
  }
}
