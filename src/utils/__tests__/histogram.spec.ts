import { describe, expect, it } from 'vitest';
import {
  histogram,
  histogramWindowRanges,
  strideSample,
} from '@/src/utils/histogram';

describe('scalar image histograms', () => {
  it('keeps inclusive integer source bins', () => {
    const values = Float32Array.from([0, 0.25, 0.5, 0.75, 1]);
    expect(histogram(values, [0, 1], 4)).toEqual([2, 2, 1, 0]);
    const integers = Int16Array.from({ length: 1024 }, (_, i) => i % 512);
    expect(
      histogramWindowRanges(histogram(integers, [0, 511], 512), [0, 511])
    ).toEqual({
      FullRange: [0, 511],
      LowContrast: [5, 507],
      MediumContrast: [10, 502],
      HighContrast: [25, 487],
    });
  });

  it('excludes missing samples from bounds and percentile ranks', () => {
    const values = Array.from({ length: 1000 }, (_, i) => i);
    const padded = [...values, ...new Array(1000).fill(NaN)];
    expect(histogram(padded, [0, 999], 512)).toEqual(
      histogram(values, [0, 999], 512)
    );
    const ranges = histogramWindowRanges(
      histogram(padded, [0, 999], 512),
      [0, 999]
    );
    expect(ranges.HighContrast).toEqual([48.828125, 949.21875]);
  });

  it('keeps constants exact, reports empty images, and rejects occupied infinities', () => {
    expect(histogram([NaN, NaN], [0, 1], 2)).toEqual([0, 0]);
    expect(histogram([], [0, 1], 2)).toEqual([0, 0]);
    const constantBins = histogram([65535, NaN, 65535], [65535, 65535], 1);
    expect(constantBins).toEqual([2]);
    expect(
      Object.values(histogramWindowRanges(constantBins, [65535, 65535]))
    ).toEqual(new Array(4).fill([65535, 65535]));
    expect(() => histogram([1, -Infinity], [0, 1], 512)).toThrow(/finite/);
  });

  it('passes small data through and samples large data across its range', () => {
    const small = Int16Array.from([3, 1, 2]);
    expect(strideSample(small, [1, 3], 3)).toBe(small);

    const large = Int16Array.from({ length: 512 * 512 }, (_, i) => i % 512);
    const sample = strideSample(large, [-7, 900], 1024);
    expect(sample).toBeInstanceOf(Int16Array);
    expect(sample.length).toBeLessThanOrEqual(1026);
    expect(Math.min(...sample)).toBe(-7);
    expect(Math.max(...sample)).toBe(900);
    // A stride of a whole row would repeat one column; the sample covers all.
    expect(new Set(sample.slice(0, -2)).size).toBe(512);
  });
});
