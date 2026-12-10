/** Minimum agreement of normalized row and column direction cosines. */
export const ORIENTATION_TOLERANCE = 1e-4;

export const dot = (left: number[], right: number[], offset = 0) =>
  left[offset] * right[offset] +
  left[offset + 1] * right[offset + 1] +
  left[offset + 2] * right[offset + 2];

export const cross = (left: number[], right: number[]) => [
  left[1] * right[2] - left[2] * right[1],
  left[2] * right[0] - left[0] * right[2],
  left[0] * right[1] - left[1] * right[0],
];

export const subtract = (left: number[], right: number[]) =>
  left.map((value, index) => value - right[index]);

export const magnitude = (vector: number[]) => Math.sqrt(dot(vector, vector));

export const orientationsAgree = (left: number[], right: number[]) =>
  dot(left, right) >= 1 - ORIENTATION_TOLERANCE &&
  dot(left, right, 3) >= 1 - ORIENTATION_TOLERANCE;
