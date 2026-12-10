import { describe, expect, it } from 'vitest';
import { jpegLosslessFrameCodec } from '../jpegLosslessFrame';

const PRECISION = 16;
// Huffman symbols 0 to 15 (the difference categories used here) all coded in 5 bits.
const CATEGORY_BITS = 5;
const CATEGORIES = 16;

/** Appends bits most significant first, stuffing a zero byte after each 0xFF. */
function bitWriter() {
  const bytes: number[] = [];
  let current = 0;
  let filled = 0;
  const write = (value: number, length: number) => {
    for (let bit = length - 1; bit >= 0; bit -= 1) {
      current = (current << 1) | ((value >> bit) & 1);
      filled += 1;
      if (filled < 8) continue;
      bytes.push(current);
      if (current === 0xff) bytes.push(0);
      current = 0;
      filled = 0;
    }
  };
  // Fills the last byte with one bits.
  const pad = () => {
    if (filled > 0) write((1 << (8 - filled)) - 1, 8 - filled);
  };
  return {
    difference: (difference: number) => {
      const category =
        difference === 0 ? 0 : Math.abs(difference).toString(2).length;
      write(category, CATEGORY_BITS);
      write(
        difference < 0 ? difference + (1 << category) - 1 : difference,
        category
      );
    },
    restart: (count: number) => {
      pad();
      bytes.push(0xff, 0xd0 + (count % 8));
    },
    end: () => {
      pad();
      return bytes;
    },
  };
}

type Predictor = (left: number, above: number, aboveLeft: number) => number;

/** ITU-T T.81 Table H.1, by selection value. */
const PREDICTORS: Record<number, Predictor> = {
  1: (left) => left,
  2: (_left, above) => above,
  3: (_left, _above, aboveLeft) => aboveLeft,
  4: (left, above, aboveLeft) => left + above - aboveLeft,
  5: (left, above, aboveLeft) => left + ((above - aboveLeft) >> 1),
  6: (left, above, aboveLeft) => above + ((left - aboveLeft) >> 1),
  7: (left, above) => (left + above) >> 1,
};

type Coding = {
  selection?: number;
  /** Rows per restart interval, or 0 for none. */
  restartRows?: number;
  /** Bits each sample is stored shifted right by. */
  pointTransform?: number;
};

/**
 * Predicts `plane[y][x]` as ITU-T T.81 H.1.2.1 does: the first row of the
 * scan and of each restart interval from the left, starting from
 * 2^(P - Pt - 1), and the first column from above.
 */
const predictorFor =
  ({ selection = 1, restartRows = 0, pointTransform = 0 }: Coding) =>
  (plane: number[][], x: number, y: number) => {
    const top = restartRows ? y - (y % restartRows) : 0;
    if (y === top)
      return x > 0 ? plane[y][x - 1] : 1 << (PRECISION - pointTransform - 1);
    if (x === 0) return plane[y - 1][0];
    return PREDICTORS[selection](
      plane[y][x - 1],
      plane[y - 1][x],
      plane[y - 1][x - 1]
    );
  };

/** A difference modulo 2^16 (ITU-T T.81 H.1.2.2), from -32767 to 32768. */
const modular = (difference: number) => ((difference + 32767) & 0xffff) - 32767;

/**
 * A lossless JPEG (process 14) of 16 bit samples, `pixels[row][column]`
 * holding each pixel's components, in one interleaved scan. No difference
 * may be 2^15 modulo 2^16.
 */
function losslessJpeg(pixels: number[][][], coding: Coding = {}) {
  const { selection = 1, restartRows = 0, pointTransform = 0 } = coding;
  const rows = pixels.length;
  const columns = pixels[0].length;
  const components = pixels[0][0].length;
  const ids = Array.from({ length: components }, (_, index) => index + 1);
  const planes = ids.map((_, component) =>
    pixels.map((row) => row.map((pixel) => pixel[component] >> pointTransform))
  );
  const predict = predictorFor(coding);
  const writer = bitWriter();
  pixels.forEach((row, y) => {
    if (restartRows && y > 0 && y % restartRows === 0)
      writer.restart(y / restartRows - 1);
    row.forEach((_pixel, x) =>
      planes.forEach((plane) =>
        writer.difference(modular(plane[y][x] - predict(plane, x, y)))
      )
    );
  });
  const interval = restartRows * columns;
  const counts = Array.from({ length: 16 }, (_, index) =>
    index + 1 === CATEGORY_BITS ? CATEGORIES : 0
  );
  return Uint8Array.from([
    ...[0xff, 0xd8],
    ...[0xff, 0xc3, 0, 8 + 3 * components, PRECISION],
    ...[rows >> 8, rows & 0xff, columns >> 8, columns & 0xff, components],
    ...ids.flatMap((id) => [id, 0x11, 0]),
    ...[0xff, 0xc4, 0, 3 + 16 + CATEGORIES, 0x00, ...counts],
    ...Array.from({ length: CATEGORIES }, (_, symbol) => symbol),
    ...(interval ? [0xff, 0xdd, 0, 4, interval >> 8, interval & 0xff] : []),
    ...[0xff, 0xda, 0, 6 + 2 * components, components],
    ...ids.flatMap((id) => [id, 0x00]),
    ...[selection, 0, pointTransform],
    ...writer.end(),
    ...[0xff, 0xd9],
  ]);
}

/** Decodes `pixels` coded as a 16 bit frame. */
function decode(pixels: number[][][], coding?: Coding) {
  const frame = jpegLosslessFrameCodec({
    columns: pixels[0].length,
    rows: pixels.length,
    components: pixels[0][0].length,
    bytesPerSample: 2,
  })(losslessJpeg(pixels, coding));
  const { buffer, byteOffset, length } = frame.samples;
  return {
    shape: frame.shape,
    samples: Array.from(new Uint16Array(buffer, byteOffset, length / 2)),
  };
}

/**
 * Four rows of three pixels whose every neighbor differs, so each predictor
 * gives a different value.
 */
const image = (components: number, scale = 1) =>
  Array.from({ length: 4 }, (_, y) =>
    Array.from({ length: 3 }, (__, x) =>
      Array.from(
        { length: components },
        (___, component) =>
          scale * (1000 + 300 * x + 50 * y + 7 * x * y + 20000 * component)
      )
    )
  );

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
    const { shape, samples } = decode(pixels);

    expect(shape).toEqual({
      columns: 2,
      rows: 2,
      components: pixels[0][0].length,
      bytesPerSample: 2,
    });
    expect(samples).toEqual(pixels.flat(2));
  });

  it.each([
    ['color with a restart interval per row', image(3), { restartRows: 1 }],
    ...[2, 3, 4, 5, 6, 7].map((selection) => [
      `selection value ${selection} with a restart interval of two rows`,
      image(1),
      { selection, restartRows: 2 },
    ]),
    ['a point transform', image(1, 4), { pointTransform: 2 }],
    [
      'selection value 7 where the difference wraps modulo 2^16',
      [
        [[1000], [1001]],
        [[1000], [65436]],
      ],
      { selection: 7 },
    ],
  ] as [string, number[][][], Coding][])(
    'decodes %s',
    (_name, pixels, coding) => {
      expect(decode(pixels, coding).samples).toEqual(pixels.flat(2));
    }
  );
});
