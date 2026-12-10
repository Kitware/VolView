import { describe, expect, it } from 'vitest';
import { gridsCoincide, type Grid } from '@/src/io/state-file/savedGrid';

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const CORONAL = [1, 0, 0, 0, 0, -1, 0, 1, 0];

const grid = (overrides: Partial<Grid> = {}): Grid => ({
  dimensions: [8, 6, 4],
  origin: [0, 0, 0],
  spacing: [1, 1, 1],
  direction: IDENTITY,
  ...overrides,
});

describe('saved image grids', () => {
  it('holds two grids equal when their corner voxels sit together', () => {
    expect(gridsCoincide(grid(), grid())).toBe(true);
    expect(gridsCoincide(grid(), grid({ origin: [0, 0, 0.5] }))).toBe(false);
    expect(gridsCoincide(grid(), grid({ spacing: [1, 1, 2] }))).toBe(false);
    expect(gridsCoincide(grid(), grid({ dimensions: [8, 6, 5] }))).toBe(false);
    // Same corners, half the slices.
    expect(
      gridsCoincide(
        grid({ dimensions: [8, 6, 3], spacing: [1, 1, 2] }),
        grid({ dimensions: [8, 6, 5] })
      )
    ).toBe(false);
    expect(gridsCoincide(grid(), grid({ direction: CORONAL }))).toBe(false);
  });

  it('tolerates a hundredth of a voxel, not more', () => {
    expect(gridsCoincide(grid(), grid({ origin: [0.005, 0, 0] }))).toBe(true);
    expect(gridsCoincide(grid(), grid({ origin: [0.02, 0, 0] }))).toBe(false);
  });

  // The same voxels stacked the other way round are other indices.
  it('tells a reversed stack from the same one', () => {
    const reversed = grid({
      origin: [0, 0, 3],
      direction: [1, 0, 0, 0, 1, 0, 0, 0, -1],
    });
    expect(gridsCoincide(grid(), reversed)).toBe(false);
  });

  it('ignores the spacing of an axis one voxel thick', () => {
    const slice = grid({ dimensions: [8, 6, 1] });
    expect(gridsCoincide(slice, { ...slice, spacing: [1, 1, 0.8] })).toBe(true);
    expect(gridsCoincide(slice, { ...slice, spacing: [1, 2, 0.8] })).toBe(
      false
    );
  });

  it('compares a bounded grid with the extent it claims on its parent', () => {
    const parent = grid({
      origin: [10, 20, 30],
      spacing: [1, 2, 3],
      direction: CORONAL,
    });
    const extent = [2, 4, 1, 3, 1, 2];
    // Index [2, 1, 1] of the parent: 2 along x, 1 * 2 along -z, 1 * 3 along y.
    const mask = grid({
      dimensions: [3, 3, 2],
      origin: [12, 23, 28],
      spacing: parent.spacing,
      direction: CORONAL,
    });
    expect(gridsCoincide(mask, parent, extent)).toBe(true);
    expect(gridsCoincide(mask, parent, [2, 4, 1, 3, 2, 3])).toBe(false);
    expect(gridsCoincide(mask, parent, [2, 4, 1, 3, 1, 3])).toBe(false);
  });

  it('places nothing on a grid without a usable placement', () => {
    expect(gridsCoincide(grid({ spacing: [1, 0, 1] }), grid())).toBe(false);
    expect(gridsCoincide(grid({ origin: [NaN, 0, 0] }), grid())).toBe(false);
  });

  // Unit row and column a ten-thousandth off square, as a header with
  // cosines printed to four decimals gives.
  const skew = 1e-4;
  const square = Math.sqrt(1 - skew * skew);
  const skewed = grid({
    dimensions: [512, 512, 3],
    origin: [-100, 20, 5],
    spacing: [0.5, 0.5, 2],
    direction: [1, 0, 0, skew, square, 0, 0, 0, square],
  });

  it('holds a grid with axes slightly off square equal to itself', () => {
    expect(gridsCoincide(skewed, skewed)).toBe(true);
    expect(gridsCoincide(skewed, { ...skewed, origin: [-100, 20.05, 5] })).toBe(
      false
    );
  });

  // Sessions before 9.1.0 kept cosines as printed, a little off unit length.
  it('ignores the length of an axis vector, not its spacing', () => {
    const long = {
      ...skewed,
      direction: skewed.direction.map((value, at) =>
        at >= 3 && at < 6 ? value * (1 + 2e-5) : value
      ),
    };
    expect(gridsCoincide(long, skewed)).toBe(true);
    expect(gridsCoincide(skewed, long)).toBe(true);
    const stretched = { ...skewed, spacing: [0.5, 0.5 * (1 + 2e-4), 2] };
    expect(gridsCoincide(stretched, skewed)).toBe(false);
  });

  it('refuses a direction that spans no volume', () => {
    const flat = grid({ direction: [1, 0, 0, 1, 0, 0, 0, 0, 1] });
    expect(gridsCoincide(flat, grid())).toBe(false);
  });
});
