import { fullExtent } from '@/src/segmentation/geometry';

/**
 * Where an image puts its voxels. `direction` holds the three index axis
 * vectors in turn, as vtkImageData.getDirection() does. They are compared as
 * unit vectors: spacing, not a direction's length, says how far voxels step.
 */
export type Grid = {
  dimensions: readonly number[];
  origin: readonly number[];
  spacing: readonly number[];
  direction: readonly number[];
};

/** The grid a vtk image holds. */
export const gridOfImage = (image: {
  getDimensions(): number[];
  getOrigin(): number[];
  getSpacing(): number[];
  getDirection(): ArrayLike<number>;
}): { [Key in keyof Grid]: number[] } => ({
  dimensions: [...image.getDimensions()],
  origin: [...image.getOrigin()],
  spacing: [...image.getSpacing()],
  direction: Array.from(image.getDirection()),
});

/** Voxel centres further apart than this fraction of a voxel are different voxels. */
const VOXEL_TOLERANCE = 1e-2;

const AXES = [0, 1, 2] as const;

/** An axis's unit vector: a direction's length is not where voxels go, its spacing is. */
const axisVector = ({ direction }: Grid, axis: number) => {
  const vector = direction.slice(axis * 3, axis * 3 + 3);
  const length = Math.hypot(...vector);
  return vector.map((value) => value / length);
};

function indexToWorld(grid: Grid, index: readonly number[]) {
  const world = [...grid.origin];
  AXES.forEach((axis) => {
    const vector = axisVector(grid, axis);
    const step = index[axis] * grid.spacing[axis];
    AXES.forEach((component) => {
      world[component] += vector[component] * step;
    });
  });
  return world;
}

const determinant = (m: readonly (readonly number[])[]) =>
  m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) -
  m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) +
  m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);

/**
 * Solves indexToWorld for the index. Axes are not assumed square: a loader
 * keeps row and column cosines up to a thousandth off square.
 */
function worldToIndex(grid: Grid, world: readonly number[]) {
  const offset = world.map(
    (value, component) => value - grid.origin[component]
  );
  const steps = AXES.map((axis) =>
    axisVector(grid, axis).map((value) => value * grid.spacing[axis])
  );
  // Rows are world components, columns index axes.
  const matrix = AXES.map((component) =>
    AXES.map((axis) => steps[axis][component])
  );
  const whole = determinant(matrix);
  return AXES.map(
    (axis) =>
      determinant(
        matrix.map((row, component) =>
          row.map((value, column) =>
            column === axis ? offset[component] : value
          )
        )
      ) / whole
  );
}

/** The corners of an inclusive index extent, [iMin, iMax, jMin, jMax, kMin, kMax]. */
const extentCorners = (extent: readonly number[]) =>
  Array.from({ length: 8 }, (_, corner) =>
    AXES.map((axis) => extent[axis * 2 + ((corner >> axis) & 1)])
  );

const isPlaced = ({ origin, spacing, direction }: Grid) =>
  origin.length === 3 &&
  spacing.length === 3 &&
  direction.length === 9 &&
  [...origin, ...spacing, ...direction].every(Number.isFinite) &&
  spacing.every((value) => value !== 0);

/**
 * Whether `grid` puts all its voxels where `reference` puts those of
 * `referenceExtent`: equal sizes, and every corner voxel centre within a
 * hundredth of a voxel. Corners rather than matrices, so an axis one voxel
 * thick may differ in a spacing and direction that place nothing.
 */
export function gridsCoincide(
  grid: Grid,
  reference: Grid,
  referenceExtent: readonly number[] = fullExtent(reference.dimensions)
) {
  if (!isPlaced(grid) || !isPlaced(reference)) return false;
  const sizes = (box: readonly number[]) =>
    AXES.map((axis) => box[axis * 2 + 1] - box[axis * 2]);
  const referenceSizes = sizes(referenceExtent);
  const extent = fullExtent(grid.dimensions);
  if (!sizes(extent).every((size, axis) => size === referenceSizes[axis]))
    return false;
  const expected = extentCorners(referenceExtent);
  return extentCorners(extent).every((corner, at) =>
    worldToIndex(reference, indexToWorld(grid, corner)).every(
      (value, axis) => Math.abs(value - expected[at][axis]) <= VOXEL_TOLERANCE
    )
  );
}
