import type { InstanceFacts } from '../planDicomCollections';
import { ORIENTATION_TOLERANCE } from '../orientation';

export const IDENTITY_ORIENTATION = [1, 0, 0, 0, 1, 0];

// Rotates the second orientation row by theta, leaving both rows unit length.
export const tiltedOrientation = (theta: number) => [
  1,
  0,
  0,
  0,
  Math.cos(theta),
  Math.sin(theta),
];

// A tilt for tiltedOrientation that the bucketing tolerance still accepts.
export const WITHIN_TOLERANCE = Math.acos(1 - ORIENTATION_TOLERANCE / 2);

// The position and its projection are one fact, so a fixture naming only the
// projection gets the axial position that produces it.
const positionFor = (overrides: Partial<InstanceFacts>) => {
  if ('position' in overrides) return overrides.position;
  const projected =
    'projectedPosition' in overrides ? overrides.projectedPosition : 0;
  return projected === undefined ? undefined : [0, 0, projected];
};

const defaults = (sopInstanceUid: string | undefined): InstanceFacts => ({
  sopInstanceUid,
  seriesNumber: '1',
  sliceThickness: '1',
  seriesDate: '20240101',
  rows: '4',
  columns: '4',
  samplesPerPixel: '1',
  numberOfFrames: '1',
  orientation: IDENTITY_ORIENTATION,
  position: [0, 0, 0],
  projectedPosition: 0,
  pixelSpacing: [1, 1],
  instanceNumber: 1,
});

export const makeFacts = (
  sopInstanceUid: string | undefined,
  overrides: Partial<InstanceFacts> = {}
): InstanceFacts => ({
  ...defaults(sopInstanceUid),
  ...overrides,
  position: positionFor(overrides),
});

export const clone = (value: unknown) => JSON.parse(JSON.stringify(value));
