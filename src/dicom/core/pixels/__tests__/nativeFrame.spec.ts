import { describe, expect, it } from 'vitest';
import { componentRanges } from '../../volume/allocateVolume';
import { plainSamples } from '../frameSamples';
import {
  decodeNativeFrames,
  packedSample,
  type NativePixelFormat,
} from '../nativeFrame';
import type { Palette } from '../palette';
import { patternWords, storedWordBytes } from '@/tests/nativePixelDicom';

const mono = (overrides: Partial<NativePixelFormat>): NativePixelFormat => ({
  rows: 1,
  columns: 4,
  samplesPerPixel: 1,
  photometricInterpretation: 'MONOCHROME2',
  planar: false,
  bitsAllocated: 16,
  bitsStored: 16,
  highBit: (overrides.bitsStored ?? 16) - 1,
  signed: false,
  littleEndian: true,
  rescaleSlope: 1,
  rescaleIntercept: 0,
  ...overrides,
});

/** Each pixel's Y, Cb and Cr as stored, interleaved. */
function storedYbr(
  bytes: Uint8Array,
  { rows, columns, photometricInterpretation, planar }: NativePixelFormat
) {
  const pixels = rows * columns;
  const ybr = new Uint8Array(pixels * 3);
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const pair = (pixel >> 1) * 4;
    const components =
      photometricInterpretation === 'YBR_FULL_422'
        ? [bytes[pair + (pixel & 1)], bytes[pair + 2], bytes[pair + 3]]
        : [0, 1, 2].map((component) =>
            planar
              ? bytes[component * pixels + pixel]
              : bytes[pixel * 3 + component]
          );
    ybr.set(components, pixel * 3);
  }
  return ybr;
}

/** Full range YCbCr (ITU-R BT.601) as RGB, an independent reference. */
function ybrAsRgb(ybr: Uint8Array) {
  const rgb = new Uint8ClampedArray(ybr.length);
  for (let at = 0; at < ybr.length; at += 3) {
    const y = ybr[at];
    const cb = ybr[at + 1] - 128;
    const cr = ybr[at + 2] - 128;
    rgb[at] = y + 1.402 * cr;
    rgb[at + 1] = y - 0.344136 * cb - 0.714136 * cr;
    rgb[at + 2] = y + 1.772 * cb;
  }
  return new Uint8Array(rgb.buffer);
}

/** A palette frame's stored values, before any lookup. */
function storedValues(bytes: Uint8Array, format: NativePixelFormat) {
  const values = new Int32Array(format.rows * format.columns);
  plainSamples(bytes, { ...format, palette: undefined }, values);
  return values;
}

/**
 * Each value's palette entries as interleaved RGB: values before the first
 * mapped take the first entry, and values past the table the last.
 */
function lookedUp(values: Int32Array, { firstMapped, tables }: Palette) {
  const rgb = new Uint16Array(values.length * 3);
  values.forEach((value, pixel) =>
    tables.forEach((table, channel) => {
      const entry = Math.min(
        Math.max(value - firstMapped, 0),
        table.length - 1
      );
      rgb[pixel * 3 + channel] = table[entry];
    })
  );
  return rgb;
}

const decodeNativeFrame = (
  bytes: Uint8Array,
  format: NativePixelFormat,
  Target: Parameters<typeof decodeNativeFrames>[2]
) => {
  const { data, range, components } = decodeNativeFrames(
    bytes,
    [format],
    Target
  );
  return { samples: data, range, components };
};

describe('decodeNativeFrame', () => {
  it('masks bits above Bits Stored and sign-extends from the top stored bit', () => {
    const format = mono({ bitsStored: 12, signed: true });
    const bytes = storedWordBytes([0xf7ff, 0x0800, 0x1fff, 0xa001]);

    const { samples, range } = decodeNativeFrame(bytes, format, Int16Array);

    expect(Array.from(samples)).toEqual([2047, -2048, -1, 1]);
    expect(range).toEqual([[-2048, 2047]]);
  });

  it('reads unsigned and 32 bit words whole', () => {
    const unsigned = decodeNativeFrame(
      storedWordBytes([0xf123, 0, 1, 0xffff]),
      mono({ bitsStored: 12 }),
      Uint16Array
    );
    const words32 = new Uint8Array(new Uint32Array([0xffffffff, 7]).buffer);
    const signed32 = decodeNativeFrame(
      words32,
      mono({ columns: 2, bitsAllocated: 32, bitsStored: 32, signed: true }),
      Int32Array
    );
    const unsigned32 = decodeNativeFrame(
      words32,
      mono({ columns: 2, bitsAllocated: 32, bitsStored: 32 }),
      Uint32Array
    );

    expect(Array.from(unsigned.samples)).toEqual([0x123, 0, 1, 0xfff]);
    expect(Array.from(signed32.samples)).toEqual([-1, 7]);
    expect(Array.from(unsigned32.samples)).toEqual([4294967295, 7]);
  });

  it('reads big endian words, from any byte offset', () => {
    const file = new Uint8Array([
      0xff, 0x01, 0x02, 0x80, 0x00, 0, 0, 0xff, 0xff,
    ]);

    const { samples } = decodeNativeFrame(
      file.subarray(1),
      mono({ littleEndian: false, signed: true }),
      Int16Array
    );

    expect(Array.from(samples)).toEqual([0x0102, -32768, 0, -1]);
  });

  it('interleaves planar color and ranges each component', () => {
    const planes = new Uint8Array([1, 2, 30, 40, 250, 200]);

    const { samples, range, components } = decodeNativeFrame(
      planes,
      mono({
        columns: 2,
        samplesPerPixel: 3,
        photometricInterpretation: 'RGB',
        planar: true,
        bitsAllocated: 8,
        bitsStored: 8,
      }),
      Uint8Array
    );

    expect(components).toBe(3);
    expect(Array.from(samples)).toEqual([1, 30, 250, 2, 40, 200]);
    expect(range).toEqual([
      [1, 2],
      [30, 40],
      [200, 250],
    ]);
  });

  it('copies words that are already their values and ranges each component', () => {
    const rgb = decodeNativeFrame(
      new Uint8Array([1, 30, 250, 2, 40, 200]),
      mono({
        columns: 2,
        samplesPerPixel: 3,
        photometricInterpretation: 'RGB',
        bitsAllocated: 8,
        bitsStored: 8,
      }),
      Uint8Array
    );
    const gray = decodeNativeFrame(
      storedWordBytes([7, 0xffff, 0, 300]),
      mono({}),
      Uint16Array
    );

    expect(Array.from(rgb.samples)).toEqual([1, 30, 250, 2, 40, 200]);
    expect(rgb.range).toEqual([
      [1, 2],
      [30, 40],
      [200, 250],
    ]);
    expect(Array.from(gray.samples)).toEqual([7, 0xffff, 0, 300]);
    expect(gray.range).toEqual([[0, 0xffff]]);
  });

  it('applies the modality rescale and ranges values before storing them', () => {
    const bytes = storedWordBytes([3, 0, 1, 600]);

    const fractional = decodeNativeFrame(
      bytes,
      mono({ rescaleSlope: 0.5, rescaleIntercept: -0.25 }),
      Float64Array
    );
    const narrow = decodeNativeFrame(bytes, mono({}), Uint8Array);

    expect(Array.from(fractional.samples)).toEqual([1.25, -0.25, 0.25, 299.75]);
    expect(narrow.range).toEqual([[0, 600]]);
  });

  it('rounds a fractional rescale into a Float32 volume', () => {
    const format = mono({ rescaleSlope: 0.1, rescaleIntercept: 0.3 });

    const { samples, range } = decodeNativeFrame(
      storedWordBytes([3, 0, 1, 600]),
      format,
      Float32Array
    );

    const exact = [3, 0, 1, 600].map((stored) => stored * 0.1 + 0.3);
    expect(Array.from(samples)).toEqual(exact.map(Math.fround));
    expect(range).toEqual([[Math.min(...exact), Math.max(...exact)]]);
  });

  it.each([
    [
      'an unsigned 8 bit word',
      { bitsAllocated: 8, bitsStored: 6 },
      [0xff, 0x41],
      [0x3f, 0x01],
    ],
    [
      'a signed 8 bit word, sign extending from the top stored bit',
      { bitsAllocated: 8, bitsStored: 7, signed: true },
      [0x7f, 0xc0],
      [-1, -64],
    ],
    [
      'a 32 bit word',
      { bitsAllocated: 32, bitsStored: 24 },
      [0x56, 0x34, 0x12, 0xff, 7, 0, 0, 0xff],
      [0x123456, 7],
    ],
  ])('masks %s to Bits Stored', (_name, format, stored, samples) => {
    const decoded = decodeNativeFrame(
      Uint8Array.from(stored),
      mono({ columns: 2, ...format }),
      Float64Array
    );

    expect(Array.from(decoded.samples)).toEqual(samples);
  });

  it.each([
    ['in order', false, [1, 2, 3, 4]],
    ['swapped within each 16 bit word', true, [2, 1, 4, 3]],
  ])('reads 8 bit samples %s', (_name, swappedPairs, samples) => {
    const decoded = decodeNativeFrame(
      Uint8Array.from([1, 2, 3, 4]),
      mono({ bitsAllocated: 8, bitsStored: 8, swappedPairs }),
      Uint8Array
    );

    expect(Array.from(decoded.samples)).toEqual(samples);
  });

  it.each([
    ['interleaved YBR_FULL', 'YBR_FULL', false, [128, 128, 128, 76, 85, 255]],
    ['planar YBR_FULL', 'YBR_FULL', true, [128, 76, 128, 85, 128, 255]],
  ])(
    'converts %s color to RGB',
    (_name, photometricInterpretation, planar, stored) => {
      const { samples, range, components } = decodeNativeFrame(
        Uint8Array.from(stored),
        mono({
          columns: 2,
          samplesPerPixel: 3,
          photometricInterpretation,
          planar,
          bitsAllocated: 8,
          bitsStored: 8,
        }),
        Uint8Array
      );

      expect(Array.from(samples)).toEqual([128, 128, 128, 254, 0, 0]);
      expect(range).toEqual([
        [128, 254],
        [0, 128],
        [0, 128],
      ]);
      expect(components).toBe(3);
    }
  );

  it.each([
    ['in file order', false, [128, 76, 85, 255], [255, 52, 52, 254, 0, 0]],
    [
      'with its byte pairs put back in order first',
      true,
      [150, 100, 128, 128],
      [100, 100, 100, 150, 150, 150],
    ],
  ])(
    'converts YBR_FULL_422 color, whose pixel pairs share chroma, to RGB %s',
    (_name, swappedPairs, stored, rgb) => {
      const { samples } = decodeNativeFrame(
        Uint8Array.from(stored),
        mono({
          columns: 2,
          samplesPerPixel: 3,
          photometricInterpretation: 'YBR_FULL_422',
          bitsAllocated: 8,
          bitsStored: 8,
          swappedPairs,
        }),
        Uint8Array
      );

      expect(Array.from(samples)).toEqual(rgb);
    }
  );

  const ybr = (overrides: Partial<NativePixelFormat>) =>
    mono({
      samplesPerPixel: 3,
      photometricInterpretation: 'YBR_FULL',
      bitsAllocated: 8,
      bitsStored: 8,
      ...overrides,
    });

  // Blue falls halfway between two values at Cb 3 and 253, and green at Cb
  // and Cr of 78 and 178 together.
  const TIES = [3, 78, 178, 253];

  it.each([
    ['interleaved YBR_FULL', 'YBR_FULL', false],
    ['planar YBR_FULL', 'YBR_FULL', true],
    ['YBR_FULL_422', 'YBR_FULL_422', false],
  ])(
    'converts %s as converting it and then reading the colors does',
    (_name, photometricInterpretation, planar) => {
      const format = ybr({
        rows: 32,
        columns: 32,
        photometricInterpretation,
        planar,
      });
      // Away from ties, where the two round differently.
      const bytes = Uint8Array.from(patternWords(32 * 32 * 3, 8, 5), (byte) =>
        TIES.includes(byte) ? byte + 1 : byte
      );

      const { samples, range } = decodeNativeFrame(bytes, format, Uint8Array);

      const expected = ybrAsRgb(storedYbr(bytes, format));
      expect(samples).toEqual(expected);
      expect(range).toEqual(componentRanges(expected, 3));
    }
  );

  it('rounds a color halfway between two up, as pydicom does', () => {
    // Blue at 222.5 and 32.5, then green at 18.5 and 236.5.
    const stored = [1, 253, 128, 254, 3, 128, 0, 178, 78, 255, 78, 178];

    const { samples } = decodeNativeFrame(
      Uint8Array.from(stored),
      ybr({ columns: 4 }),
      Uint8Array
    );

    expect(Array.from(samples)).toEqual([
      1, 0, 223, 254, 255, 33, 0, 19, 89, 255, 237, 166,
    ]);
  });

  it('masks YBR samples to Bits Stored before converting them', () => {
    const decoded = (stored: number[], bitsStored: number) =>
      Array.from(
        decodeNativeFrame(
          Uint8Array.from(stored),
          ybr({ columns: 1, bitsStored }),
          Uint8Array
        ).samples
      );

    expect(decoded([0xc0, 0x40, 0x7f], 7)).toEqual(
      decoded([0x40, 0x40, 0x7f], 8)
    );
  });

  it('keeps the colors of signed YBR samples as signed bytes', () => {
    const { samples } = decodeNativeFrame(
      Uint8Array.from([100, 0, 0]),
      ybr({ columns: 1, signed: true }),
      Int8Array
    );

    // Green converts to 235, which as a signed byte is -21.
    expect(Array.from(samples)).toEqual([0, -21, 0]);
  });

  const paletteFrom = (firstMapped: number, bits: 8 | 16, scale = 1) => ({
    photometricInterpretation: 'PALETTE COLOR',
    palette: {
      firstMapped,
      bits,
      tables: [10, 11, 12].map((first) =>
        Uint16Array.from([0, 10, 20, 30], (step) => (first + step) * scale)
      ) as unknown as Palette['tables'],
    },
  });

  it.each([
    [
      'unsigned 8 bit values, clamped to the table',
      { bitsAllocated: 8, bitsStored: 8, ...paletteFrom(1, 8) },
      [0, 1, 4, 0xff],
      [10, 11, 12, 10, 11, 12, 40, 41, 42, 40, 41, 42],
    ],
    [
      'signed 8 bit values from a negative first mapped',
      { bitsAllocated: 8, bitsStored: 8, signed: true, ...paletteFrom(-2, 8) },
      [0xfe, 0xff, 0, 1],
      [10, 11, 12, 20, 21, 22, 30, 31, 32, 40, 41, 42],
    ],
    [
      'signed 16 bit values from a negative first mapped',
      { signed: true, ...paletteFrom(-2, 8) },
      [0xfe, 0xff, 0xff, 0xff, 0, 0, 1, 0],
      [10, 11, 12, 20, 21, 22, 30, 31, 32, 40, 41, 42],
    ],
    [
      'unsigned values masked to Bits Stored',
      { bitsStored: 12, ...paletteFrom(4, 8) },
      Array.from(storedWordBytes([0x1005, 0x1004, 0xf006, 0x0007])),
      [20, 21, 22, 10, 11, 12, 30, 31, 32, 40, 41, 42],
    ],
    [
      'signed values sign extended from Bits Stored',
      { bitsStored: 12, signed: true, ...paletteFrom(-6, 8) },
      Array.from(storedWordBytes([0x0ffb, 0x0ffa, 0xfffc, 0x0ffd])),
      [20, 21, 22, 10, 11, 12, 30, 31, 32, 40, 41, 42],
    ],
    [
      '16 bit values to 16 bit color',
      paletteFrom(0, 16, 1000),
      [3, 0, 0, 0, 1, 0, 2, 0],
      [
        40000, 41000, 42000, 10000, 11000, 12000, 20000, 21000, 22000, 30000,
        31000, 32000,
      ],
    ],
  ])('looks up %s in the palette', (_name, format, stored, rgb) => {
    const { samples, components } = decodeNativeFrame(
      Uint8Array.from(stored),
      mono(format),
      Uint16Array
    );

    expect(Array.from(samples)).toEqual(rgb);
    expect(components).toBe(3);
  });

  it.each([
    ['unsigned 8 bit', { bitsAllocated: 8, bitsStored: 8 }, 8, 40],
    ['signed 8 bit', { bitsAllocated: 8, bitsStored: 8, signed: true }, 8, -60],
    ['unsigned 12 bit', { bitsStored: 12 }, 16, 900],
    ['signed 12 bit', { bitsStored: 12, signed: true }, 16, -700],
    ['signed 16 bit', { signed: true }, 16, -20000],
  ] as const)(
    'looks %s values up as reading them and then the palette does',
    (_name, stored, bits, firstMapped) => {
      const tables = [1, 2, 3].map((seed) =>
        Uint16Array.from(patternWords(1500, bits, seed))
      ) as unknown as Palette['tables'];
      const format = mono({
        rows: 32,
        columns: 32,
        ...stored,
        photometricInterpretation: 'PALETTE COLOR',
        palette: { firstMapped, bits, tables },
      });
      const bytes = Uint8Array.from(patternWords(32 * 32 * 2, 8, 4));

      const { samples, range } = decodeNativeFrame(bytes, format, Uint16Array);

      const expected = lookedUp(storedValues(bytes, format), format.palette!);
      expect(samples).toEqual(expected);
      expect(range).toEqual(componentRanges(expected, 3));
    }
  );

  it('maps grayscale through its Modality LUT, clamped to the table', () => {
    const { samples, range } = decodeNativeFrame(
      storedWordBytes([0xffff, 0, 1, 0x8000]),
      mono({
        signed: true,
        modalityLut: {
          firstMapped: -1,
          bits: 16,
          values: Uint16Array.of(100, 200, 300),
        },
      }),
      Uint16Array
    );

    expect(Array.from(samples)).toEqual([100, 200, 300, 100]);
    expect(range).toEqual([[100, 300]]);
  });

  const grayFormats = [
    [8, 8],
    [16, 12],
    [16, 16],
    [32, 32],
  ] as const;

  /** Extremes, the sign bit and pseudo random words, high bits included. */
  const grayWords = (bitsAllocated: number, bitsStored: number) => {
    let seed = bitsAllocated * 100 + bitsStored;
    const random = Array.from({ length: 48 }, () => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed % 2 ** bitsAllocated;
    });
    const sign = 2 ** (bitsStored - 1);
    return [
      0,
      1,
      sign - 1,
      sign,
      2 * sign - 1,
      2 ** bitsAllocated - 1,
      ...random,
    ];
  };

  it.each(
    grayFormats.flatMap(([bitsAllocated, bitsStored]) =>
      [false, true].flatMap((signed) =>
        [
          [1, 0],
          [1, -1024],
          [0.37, -3.5],
        ].flatMap(([slope, intercept]) =>
          [Uint16Array, Int32Array, Float32Array].map((Target) => ({
            bitsAllocated,
            bitsStored,
            signed,
            slope,
            intercept,
            Target,
          }))
        )
      )
    )
  )(
    'masks, sign extends and rescales $bitsStored of $bitsAllocated bit words, signed $signed, slope $slope, intercept $intercept, into $Target.name',
    ({ bitsAllocated, bitsStored, signed, slope, intercept, Target }) => {
      const words = grayWords(bitsAllocated, bitsStored);
      const format = mono({
        columns: words.length,
        bitsAllocated,
        bitsStored,
        signed,
        rescaleSlope: slope,
        rescaleIntercept: intercept,
      });

      const { samples, range } = decodeNativeFrame(
        storedWordBytes(words, bitsAllocated),
        format,
        Target
      );

      const values = words.map((word) => {
        const low = word % 2 ** bitsStored;
        const wrapped =
          signed && low >= 2 ** (bitsStored - 1) ? low - 2 ** bitsStored : low;
        return wrapped * slope + intercept;
      });
      expect(samples).toBeInstanceOf(Target);
      expect(Array.from(samples)).toEqual(Array.from(Target.from(values)));
      expect(range).toEqual([[Math.min(...values), Math.max(...values)]]);
    }
  );

  it.each(
    grayFormats
      .filter(([, bitsStored]) => bitsStored <= 16)
      .flatMap(([bitsAllocated, bitsStored]) =>
        [Uint16Array, Int32Array, Float32Array].map((Target) => ({
          bitsAllocated,
          bitsStored,
          Target,
        }))
      )
  )(
    'decodes $bitsStored of $bitsAllocated bit words into $Target.name as an identity Modality LUT does',
    ({ bitsAllocated, bitsStored, Target }) => {
      const words = grayWords(bitsAllocated, bitsStored);
      const bytes = storedWordBytes(words, bitsAllocated);
      const format = mono({ columns: words.length, bitsAllocated, bitsStored });
      const modalityLut = {
        firstMapped: 0,
        bits: 16,
        values: Uint16Array.from({ length: 2 ** bitsStored }, (_, i) => i),
      };

      expect(decodeNativeFrame(bytes, format, Target)).toEqual(
        decodeNativeFrame(bytes, { ...format, modalityLut }, Target)
      );
    }
  );

  it('rejects a frame shorter than its format', () => {
    expect(() =>
      decodeNativeFrame(new Uint8Array(6), mono({}), Uint16Array)
    ).toThrow('A frame needs 8 bytes of Pixel Data; 6 were read');
  });
});

describe('decodeNativeFrames', () => {
  it('unpacks 1 bit frames that meet inside a byte', () => {
    const format = mono({ columns: 5, bitsAllocated: 1, bitsStored: 1 });

    const pixels = decodeNativeFrames(
      // Lowest bit first: 1 0 0 1 1, then 0 1 1 | 0 1.
      Uint8Array.from([0b11011001, 0b10]),
      [format, format],
      Uint8Array
    );

    expect(Array.from(pixels.data)).toEqual([1, 0, 0, 1, 1, 0, 1, 1, 0, 1]);
    expect(pixels).toMatchObject({
      size: [5, 1, 2],
      components: 1,
      range: [[0, 1]],
    });
  });

  it.each([
    ['unsigned', false, [0xabc, 0x123, 0xfff]],
    ['signed', true, [0xabc - 0x1000, 0x123, -1]],
  ])(
    'unpacks %s 12 bit samples packed end to end',
    (_name, signed, samples) => {
      const format = mono({
        columns: 3,
        bitsAllocated: 12,
        bitsStored: 12,
        signed,
      });

      const pixels = decodeNativeFrames(
        Uint8Array.from([0xbc, 0x3a, 0x12, 0xff, 0x0f]),
        [format],
        Int16Array
      );

      expect(Array.from(pixels.data)).toEqual(samples);
    }
  );

  it('rejects packed Pixel Data too short for its frames', () => {
    const format = mono({ columns: 5, bitsAllocated: 1, bitsStored: 1 });

    expect(() =>
      decodeNativeFrames(new Uint8Array(1), [format, format], Uint8Array)
    ).toThrow('Pixel Data holds 8 bits; its frames need 10');
  });

  it.each([
    [
      'moves samples High Bit places at the top of their words down',
      [0x1230, 0x0010, 0xfff0, 0x0020],
      [0x123, 0x001, 0xfff, 0x002],
    ],
    [
      'reads the low bits of every frame where any word has them set',
      [0x1230, 0x0010, 0x0020, 0x0ff1],
      [0x230, 0x010, 0x020, 0xff1],
    ],
  ])('%s', (_name, words, samples) => {
    const format = mono({ columns: 2, bitsStored: 12, highBit: 15 });

    const pixels = decodeNativeFrames(
      storedWordBytes(words),
      [format, format],
      Uint16Array
    );

    expect(Array.from(pixels.data)).toEqual(samples);
  });

  it('rescales each frame by its own format and ranges them each and together', () => {
    const pixels = decodeNativeFrames(
      storedWordBytes([1, 2, 3, 4]),
      [
        mono({ columns: 2 }),
        mono({ columns: 2, rescaleSlope: 2, rescaleIntercept: 10 }),
      ],
      Int16Array
    );

    expect(Array.from(pixels.data)).toEqual([1, 2, 16, 18]);
    expect(pixels.range).toEqual([[1, 18]]);
    expect(pixels.frameRanges).toEqual([
      [1, 2],
      [16, 18],
    ]);
  });
});

describe('packedSample', () => {
  // Past bit 2^31, where 32 bit operators on the position overflow.
  const byte = 2 ** 28 + 1;

  it.each([
    ['1 bit', { [byte]: 0b0110_1000 }, byte * 8 + 5, 1, 1],
    ['4 bits within a byte', { [byte]: 0b0110_1000 }, byte * 8 + 3, 4, 0b1101],
    [
      '12 bits across a byte boundary',
      { [byte]: 0xbc, [byte + 1]: 0x3a },
      byte * 8,
      12,
      0xabc,
    ],
  ])('reads %s far into Pixel Data', (_name, values, start, bits, sample) => {
    const bytes = { length: byte + 2, ...values };

    expect(packedSample(bytes, start, bits)).toBe(sample);
  });
});
