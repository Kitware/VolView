import {
  float32Holds,
  getBufferValueRange,
  valuesFitBuffer,
  samplesAreIntegral,
  type Rescale,
  type ValueRange,
} from './pixelFormat';

const UNCONVERTED =
  'Every file in a volume must decode to values its buffer can hold without conversion.';

/** What a unit decodes to, or what its header says it will. */
type UnitShape = Readonly<{
  size: readonly number[];
  components: number;
  samples: number;
}>;

export function assertSamplesRepresentable(
  decoded: ArrayLike<number>,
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
  if (!valuesFitBuffer(range, buffer)) {
    const bufferRange = getBufferValueRange(buffer)!;
    throw new Error(
      `${where} has pixel values the volume it belongs to cannot represent. ` +
        `Its pixel values run from ${range.min} to ${range.max}, but the volume's buffer is ` +
        `${buffer.constructor.name}, holding values from ${bufferRange.min} to ${bufferRange.max}. ` +
        UNCONVERTED
    );
  }
  if (!samplesAreIntegral(decoded, buffer)) {
    throw new Error(
      `${where} has fractional pixel values the volume it belongs to cannot represent. ` +
        `Its pixel values run from ${range.min} to ${range.max}, but the volume's buffer is ` +
        `${buffer.constructor.name}, which holds only whole numbers. ` +
        UNCONVERTED
    );
  }
}

// One frame per file in a multi-file volume, or any run of a lone instance's
// frames. A decoded unit has to fill its slices exactly.
export function assertUnitFits(
  unit: UnitShape,
  volume: Readonly<{
    dims: readonly number[];
    components: number;
    frames: number;
    multiFile: boolean;
  }>,
  where: string
) {
  const { dims, components, frames, multiFile } = volume;
  const [width, height, unitFrames = 1] = unit.size;
  assertSampleCount(unit, where);
  if (
    width !== dims[0] ||
    height !== dims[1] ||
    unitFrames !== frames ||
    unit.components !== components
  ) {
    // A lone instance defines the volume it fails to fit, so advice about
    // agreeing with the other files only makes sense for a multi-file volume.
    const advice = multiFile
      ? ' Every file in a volume must have the same Rows, Columns, and SamplesPerPixel.'
      : '';
    throw new Error(
      `${where} does not fit the volume it belongs to. ` +
        `It decoded to ${width}x${height}x${unitFrames} with ${unit.components} component(s), ` +
        `but the volume has room for ${dims[0]}x${dims[1]}x${frames} with ${components} component(s).` +
        advice
    );
  }
}

function assertSampleCount(unit: UnitShape, where: string) {
  const [width, height, frames = 1] = unit.size;
  const expected = width * height * frames * unit.components;
  if (unit.samples !== expected)
    throw new Error(
      `${where} decoded ${unit.samples} samples; expected ${expected}`
    );
}
