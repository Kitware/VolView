/** An 8 bit grayscale slice, small enough to encode as a thumbnail. */
export type ThumbnailSlice = {
  width: number;
  height: number;
  data: Uint8Array;
};

type SliceToThumbnailInput = {
  data: ArrayLike<number>;
  width: number;
  height: number;
  // Samples per pixel; RGB samples are converted to luminance.
  components: number;
  // The window mapped onto 0..255; the shown samples' own when absent.
  range?: readonly [number, number];
  // MONOCHROME1: the low end of the window displays white.
  inverted?: boolean;
};

const THUMBNAIL_MAX_SIZE = 256;

const BYTE_MAX = 255;

const thumbnailSample = (
  data: ArrayLike<number>,
  offset: number,
  components: number
) =>
  components >= 3
    ? 0.299 * data[offset] + 0.587 * data[offset + 1] + 0.114 * data[offset + 2]
    : data[offset];

/**
 * Every `stride`th sample of every `stride`th row, with one integer stride on
 * both axes so the aspect ratio survives.
 */
function stridedSamples({
  data,
  width,
  height,
  components,
}: SliceToThumbnailInput) {
  const stride = Math.max(
    1,
    Math.ceil(Math.max(width, height) / THUMBNAIL_MAX_SIZE)
  );
  const thumbWidth = Math.ceil(width / stride);
  const thumbHeight = Math.ceil(height / stride);
  const samples = new Float64Array(thumbWidth * thumbHeight);
  for (let row = 0; row < thumbHeight; row += 1)
    for (let column = 0; column < thumbWidth; column += 1)
      samples[row * thumbWidth + column] = thumbnailSample(
        data,
        (row * width + column) * stride * components,
        components
      );
  return { thumbWidth, thumbHeight, samples };
}

function finiteRange(samples: Float64Array) {
  let low = Infinity;
  let high = -Infinity;
  for (const sample of samples) {
    if (!Number.isFinite(sample)) continue;
    if (sample < low) low = sample;
    if (sample > high) high = sample;
  }
  return [low, high] as const;
}

/**
 * Downsamples one slice and casts it to 8 bit grayscale, by default windowed
 * to the samples it shows.
 */
export function sliceToThumbnail(input: SliceToThumbnailInput) {
  const { range, inverted = false } = input;
  const { thumbWidth, thumbHeight, samples } = stridedSamples(input);
  const [low, high] = range ?? finiteRange(samples);
  const span = high - low;
  const thumbData = new Uint8Array(samples.length);
  if (span > 0)
    for (let index = 0; index < samples.length; index += 1) {
      const sample = samples[index];
      if (!Number.isFinite(sample)) continue;
      const scaled = Math.round(((sample - low) / span) * BYTE_MAX);
      const byte = Math.min(BYTE_MAX, Math.max(0, scaled));
      thumbData[index] = inverted ? BYTE_MAX - byte : byte;
    }

  return { width: thumbWidth, height: thumbHeight, data: thumbData };
}

/** Encodes an image as a PNG data URI, or undefined without a 2D canvas. */
export function imageDataToPngUri(image: ImageData) {
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext('2d');
  if (!context) return undefined;
  context.putImageData(image, 0, 0);
  return canvas.toDataURL('image/png');
}

/** Encodes a thumbnail slice as a PNG data URI. */
export function encodeThumbnailToUri(slice: ThumbnailSlice) {
  const { width, height, data } = slice;
  const image = new ImageData(width, height);
  const pixels = new Uint32Array(image.data.buffer);
  // ABGR order.
  data.forEach((byte, index) => {
    pixels[index] = (BYTE_MAX << 24) | (byte << 16) | (byte << 8) | byte;
  });
  return imageDataToPngUri(image) ?? '';
}
