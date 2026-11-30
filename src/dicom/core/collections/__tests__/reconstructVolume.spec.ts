import { describe, expect, it } from 'vitest';
import { Tags } from '../../metadata/dicomTags';
import { sliceNormalOf } from '../instanceFacts';
import { reconstructVolume } from '../reconstructVolume';
import { bilateralSagittalSlabs } from './idcSeriesFixtures';
import { sliceFacts, type SliceOptions } from './sliceFixture';

// An axial slice at z on a half millimeter grid.
const slice = (z: number | null, options: SliceOptions = {}) =>
  sliceFacts({
    z,
    ...options,
    tags: { [Tags.PixelSpacing]: '0.5\\0.5', ...options.tags },
  });

const stack = (zs: number[]) => zs.map((z) => slice(z));

// A gantry tilted by theta leans the columns into z, so each slice plane sits
// sideways of the last as the table advances along z.
const tiltedSlice = (z: number, theta: number) =>
  slice(z, {
    orientation: [1, 0, 0, 0, Math.cos(theta), Math.sin(theta)].join('\\'),
  });

describe('reconstructVolume', () => {
  it('measures an evenly spaced stack and maps every member to its slot', () => {
    const result = reconstructVolume(stack([-10, -6, -2, 2, 6]));

    expect(result.kind).toBe('regular');
    expect(result.sliceSpacing).toBeCloseTo(4, 12);
  });

  it('derives the spacing from the endpoints once every gap matches', () => {
    const result = reconstructVolume(stack([0, 9, 18]));

    expect(result.kind).toBe('regular');
    expect(result.sliceSpacing).toBe(9);
  });

  it('has no spacing to derive from a single member', () => {
    const result = reconstructVolume(stack([7]));

    expect(result.kind).toBe('regular');
    expect(result.sliceSpacing).toBeUndefined();
  });

  it('accepts a single plane without patient position or orientation', () => {
    expect(reconstructVolume([{}])).toEqual({
      kind: 'regular',
      sliceSpacing: undefined,
    });
  });

  it('does not treat a positionless multi-frame instance as a single plane', () => {
    expect(reconstructVolume([{ numberOfFrames: '3' }])).toMatchObject({
      kind: 'irregular',
      reason: 'unreadable-geometry',
    });
  });

  // IDC series 1.3.6.1.4.1.14519.5.2.1.7009.2403.337074050757748643824459343650
  // ("WB_3D_NON-AC"): whole-body PET stepping by 3.27mm with the occasional
  // 3.35mm step from printing precision. One lattice, printed unevenly.
  it('accepts the printing jitter of quantized whole-body PET positions', () => {
    const result = reconstructVolume(stack([0, 3.27, 6.54, 9.89, 13.16]));

    expect(result.kind).toBe('regular');
    expect(result.sliceSpacing).toBeCloseTo(3.29, 2);
  });

  // The two slabs are 4mm stacks 42.439mm apart, so no lattice holds them.
  it('calls the bilateral sagittal slabs an irregular stack', () => {
    const members = stack(
      bilateralSagittalSlabs
        .flatMap((group) => group.zs)
        .sort((left, right) => left - right)
    );

    const result = reconstructVolume(members);

    expect(members).toHaveLength(66);
    expect(result.kind).toBe('irregular');
    expect(result).toMatchObject({ reason: 'uneven-slice-spacing' });
    // The fallback keeps the distance between the outermost slices.
    expect(result.sliceSpacing).toBeCloseTo(4.59137, 4);
  });

  it('reports a hole in an otherwise even stack as irregular', () => {
    const result = reconstructVolume(stack([0, 4, 8, 20, 24]));

    expect(result).toMatchObject({
      kind: 'irregular',
      reason: 'uneven-slice-spacing',
    });
  });

  it('reports a repeated slice position as irregular', () => {
    const result = reconstructVolume(stack([0, 4, 4, 8]));

    expect(result).toMatchObject({
      kind: 'irregular',
      reason: 'repeated-position',
    });
  });

  it('reports a member whose position cannot be read as irregular', () => {
    const result = reconstructVolume([...stack([0, 4]), slice(null)]);

    expect(result).toMatchObject({
      kind: 'irregular',
      reason: 'unreadable-geometry',
    });
    expect(result.sliceSpacing).toBeUndefined();
  });

  it('reports a slice shifted within its own plane as irregular', () => {
    const shifted = slice(null, {
      tags: { [Tags.ImagePositionPatient]: '0\\30\\8' },
    });

    const result = reconstructVolume([...stack([0, 4]), shifted]);

    expect(result).toMatchObject({
      kind: 'irregular',
      reason: 'in-plane-shift',
    });
    // The fallback is a step the members do take, not the one to the outlier.
    expect(result.sliceSpacing).toBeCloseTo(4, 12);
  });

  it('steps a tilted gantry stack by the distance its slices advance', () => {
    const theta = Math.PI / 9;

    const result = reconstructVolume(
      [0, 3, 6, 9].map((z) => tiltedSlice(z, theta))
    );

    expect(result).toMatchObject({
      kind: 'irregular',
      reason: 'in-plane-shift',
    });
    // The table stepped 3mm a slice, which is the extent ITK's series reader
    // keeps too; the shear is warned about, not folded into the spacing.
    expect(result.sliceSpacing).toBeCloseTo(3, 12);
  });

  // Cosines printed to three decimals tilt the normal by most of a thousandth
  // of a radian, so a 300mm stack drifts a quarter millimeter in plane.
  it('accepts three decimal cosines over a long double oblique stack', () => {
    const [a, b] = [13.95, 29.7].map((degrees) => (degrees * Math.PI) / 180);
    const axes = [
      ...[Math.cos(b), 0, -Math.sin(b)],
      ...[Math.sin(a) * Math.sin(b), Math.cos(a), Math.sin(a) * Math.cos(b)],
    ];
    const normal = sliceNormalOf(axes) as number[];
    const printed = (values: number[], digits: number) =>
      values.map((value) => value.toFixed(digits)).join('\\');

    const result = reconstructVolume(
      Array.from({ length: 200 }, (_, i) =>
        slice(null, {
          orientation: printed(axes, 3),
          tags: {
            [Tags.ImagePositionPatient]: printed(
              normal.map((value) => value * i * 1.5),
              4
            ),
          },
        })
      )
    );

    expect(result.kind).toBe('regular');
    expect(result.sliceSpacing).toBeCloseTo(1.5, 3);
  });

  it('reports two in-plane sample spacings as irregular', () => {
    const coarse = slice(8, { tags: { [Tags.PixelSpacing]: '0.6\\0.6' } });

    const result = reconstructVolume([...stack([0, 4]), coarse]);

    expect(result).toMatchObject({
      kind: 'irregular',
      reason: 'mixed-pixel-spacing',
    });
    expect(result.sliceSpacing).toBeCloseTo(4, 12);
  });

  it('steps a stack whose orientation cannot be read by its positions', () => {
    const result = reconstructVolume(
      [0, 4, 8].map((z) => slice(z, { orientation: null }))
    );

    expect(result).toMatchObject({
      kind: 'irregular',
      reason: 'unreadable-geometry',
    });
    expect(result.sliceSpacing).toBeCloseTo(4, 12);
  });

  it('reports positions that repeat out of order as repeated', () => {
    const result = reconstructVolume(stack([0, 4, 8, 0, 4, 8]));

    expect(result).toMatchObject({
      kind: 'irregular',
      reason: 'repeated-position',
    });
  });

  // Frames of one instance are judged in stored order.
  it('reports distinct positions stored out of order as uneven, not repeated', () => {
    const result = reconstructVolume(stack([0, 2, 4, 1, 3, 5]));

    expect(result).toMatchObject({
      kind: 'irregular',
      reason: 'uneven-slice-spacing',
    });
    expect(result.sliceSpacing).toBeCloseTo(1, 12);
  });

  it('reports copies of one plane printed a hair apart as repeated, with no step', () => {
    const result = reconstructVolume(stack([40, 40.0004, 40.0007, 40.0009]));

    expect(result).toEqual({
      kind: 'irregular',
      reason: 'repeated-position',
      sliceSpacing: undefined,
    });
  });

  it('takes no step from positions that jitter about one plane', () => {
    const result = reconstructVolume(
      stack([39.997, 39.9985, 39.999, 39.9995, 40, 40.0005, 40.0015, 40.003])
    );

    expect(result.sliceSpacing).toBeUndefined();
  });

  it('has no step for members that never move', () => {
    const result = reconstructVolume(stack([5, 5, 5]));

    expect(result).toMatchObject({
      kind: 'irregular',
      reason: 'repeated-position',
    });
    expect(result.sliceSpacing).toBeUndefined();
  });

  it('projects on the normal it is given rather than on the first member', () => {
    const members = stack([0, 4, 8]);

    // On the members' own normal the stack is even; on +x it steps sideways.
    expect(reconstructVolume(members).kind).toBe('regular');
    expect(reconstructVolume(members, [1, 0, 0])).toMatchObject({
      kind: 'irregular',
      reason: 'in-plane-shift',
    });
  });

  it.each([0.01, 0.05, 0.1])(
    'detects a missing slice in a %s mm stack',
    (step) => {
      expect(
        reconstructVolume(stack([0, 1, 2, 4, 5, 6].map((i) => i * step)))
      ).toMatchObject({
        kind: 'irregular',
        reason: 'uneven-slice-spacing',
      });
    }
  );
});
