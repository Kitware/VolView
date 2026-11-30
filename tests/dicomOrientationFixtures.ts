type MergingSlice = { sop: string; z: number; orientation: string };

export const tilt = (radians: number) => {
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return [cos, sin, 0, -sin, cos, 0].join('\\');
};

/**
 * Orientation agreement is a tolerance, so it is not transitive: the between
 * instance sorts first, the greedy walk takes its cosines as the bucket
 * reference, and both others agree with it. Planned apart, the pair merges
 * into one collection once the between instance arrives.
 */
export const mergingInstances = <T>(
  instanceFor: (slice: MergingSlice) => T
) => ({
  between: instanceFor({ sop: 'sop-1', z: 2, orientation: tilt(0.01) }),
  straight: instanceFor({ sop: 'sop-2', z: 0, orientation: tilt(0) }),
  tilted: instanceFor({ sop: 'sop-3', z: 1, orientation: tilt(0.02) }),
});

/**
 * Planned together, the straight and near instances are one collection. The
 * splitter agrees with the straight one but not the near one, and sorts first,
 * so the bucket it seeds as the new reference leaves the near one behind.
 */
export const splittingInstances = <T>(
  instanceFor: (slice: MergingSlice) => T
) => ({
  splitter: instanceFor({ sop: 'sop-1', z: 2, orientation: tilt(-0.005) }),
  straight: instanceFor({ sop: 'sop-2', z: 0, orientation: tilt(0) }),
  near: instanceFor({ sop: 'sop-3', z: 1, orientation: tilt(0.01) }),
});
