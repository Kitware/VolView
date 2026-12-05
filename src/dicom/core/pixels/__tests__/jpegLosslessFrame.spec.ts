import { describe, expect, it } from 'vitest';
import { jpegLosslessFrameCodec } from '../jpegLosslessFrame';

// Huffman symbols 0 to 15 (the difference categories used here) all coded in 5 bits.
const CATEGORY_BITS = 5;
const CATEGORIES = 16;

/** Appends bits most significant first, stuffing a zero byte after each 0xFF. */
function bitWriter() {
  const bytes: number[] = [];
  let current = 0;
  let filled = 0;
  const flush = () => {
    bytes.push(current);
    if (current === 0xff) bytes.push(0);
    current = 0;
    filled = 0;
  };
  return {
    write: (value: number, length: number) => {
      for (let bit = length - 1; bit >= 0; bit -= 1) {
        current = (current << 1) | ((value >> bit) & 1);
        filled += 1;
        if (filled === 8) flush();
      }
    },
    end: () => {
      if (filled > 0) {
        current = (current << (8 - filled)) | ((1 << (8 - filled)) - 1);
        flush();
      }
      return bytes;
    },
  };
}

/**
 * A lossless JPEG (process 14) of 16 bit samples, `pixels[row][column]`
 * holding each pixel's components, in one interleaved scan predicting from
 * the left neighbor. Each difference must be under 2^15 in magnitude.
 */
function losslessJpeg(pixels: number[][][]) {
  const rows = pixels.length;
  const columns = pixels[0].length;
  const components = pixels[0][0].length;
  const ids = Array.from({ length: components }, (_, index) => index + 1);
  const writer = bitWriter();
  pixels.forEach((row, y) =>
    row.forEach((pixel, x) =>
      pixel.forEach((sample, component) => {
        const prediction =
          x > 0
            ? row[x - 1][component]
            : y > 0
              ? pixels[y - 1][0][component]
              : 1 << 15;
        const difference = sample - prediction;
        const category =
          difference === 0 ? 0 : Math.abs(difference).toString(2).length;
        writer.write(category, CATEGORY_BITS);
        writer.write(
          difference < 0 ? difference + (1 << category) - 1 : difference,
          category
        );
      })
    )
  );
  const counts = Array.from({ length: 16 }, (_, index) =>
    index + 1 === CATEGORY_BITS ? CATEGORIES : 0
  );
  return Uint8Array.from([
    ...[0xff, 0xd8],
    ...[0xff, 0xc3, 0, 8 + 3 * components, 16],
    ...[rows >> 8, rows & 0xff, columns >> 8, columns & 0xff, components],
    ...ids.flatMap((id) => [id, 0x11, 0]),
    ...[0xff, 0xc4, 0, 3 + 16 + CATEGORIES, 0x00, ...counts],
    ...Array.from({ length: CATEGORIES }, (_, symbol) => symbol),
    ...[0xff, 0xda, 0, 6 + 2 * components, components],
    ...ids.flatMap((id) => [id, 0x00]),
    ...[1, 0, 0],
    ...writer.end(),
    ...[0xff, 0xd9],
  ]);
}

describe('jpegLosslessFrameCodec', () => {
  it.each([
    [
      'gray',
      [
        [[60000], [60003]],
        [[59990], [50000]],
      ],
    ],
    [
      'color',
      [
        [
          [60000, 20000, 300],
          [60003, 20010, 290],
        ],
        [
          [59990, 19990, 310],
          [50000, 0, 305],
        ],
      ],
    ],
  ])('decodes 16 bit %s samples interleaved by pixel', (_name, pixels) => {
    const components = pixels[0][0].length;

    const frame = jpegLosslessFrameCodec({
      columns: 2,
      rows: 2,
      components,
      bytesPerSample: 2,
    })(losslessJpeg(pixels));

    expect(frame.shape).toEqual({
      columns: 2,
      rows: 2,
      components,
      bytesPerSample: 2,
    });
    expect(
      Array.from(
        new Uint16Array(
          frame.samples.buffer,
          frame.samples.byteOffset,
          frame.samples.length / 2
        )
      )
    ).toEqual(pixels.flat(2));
  });
});
