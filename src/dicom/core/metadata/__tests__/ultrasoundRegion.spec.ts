import { describe, it, expect } from 'vitest';
import { readDicomDataset } from '../readDataset';
import { concatBytes } from '../../utils';
import { syntheticSlice } from '@/tests/dicomSourceFixtures';
import { fd, sequence, us } from '@/tests/specs/syntheticDicom';
import { ultrasoundCalibration, unitToMm } from '../ultrasoundRegion';

const US_UNIT_CENTIMETERS = 3;

const item = (deltaX: number, deltaY: number, unitsX = US_UNIT_CENTIMETERS) => [
  us(0x0018, 0x6024, unitsX),
  us(0x0018, 0x6026, US_UNIT_CENTIMETERS),
  fd(0x0018, 0x602c, deltaX),
  fd(0x0018, 0x602e, deltaY),
];

const calibration = (items: Uint8Array[][]) =>
  ultrasoundCalibration(
    readDicomDataset(
      syntheticSlice({
        extraElements: [
          sequence(
            0x0018,
            0x6011,
            items.map((entry) => concatBytes(entry))
          ),
        ],
      })
    )
  );

describe('ultrasoundCalibration', () => {
  it('declares the spacing of a single region in mm', () => {
    expect(calibration([item(0.05, 0.1)])).toEqual({
      spacing: [0.5, 1],
      declared: true,
    });
  });

  it('returns nothing when no region has distances on both axes', () => {
    expect(calibration([])).toBeUndefined();
    expect(calibration([item(0.05, 0.1, 4)])).toBeUndefined();
    expect(
      ultrasoundCalibration(readDicomDataset(syntheticSlice()))
    ).toBeUndefined();
  });

  it('uses the first region with distances, undeclared among several', () => {
    expect(calibration([item(10, 10, 4), item(-0.05, 0.125)])).toEqual({
      spacing: [0.5, 1.25],
      declared: false,
    });
  });

  it.each([
    ['a zero delta', item(0, 0.1)],
    ['a missing delta', item(0.05, 0.1).slice(0, -1)],
  ])('warns for %s', (_, entry) => {
    expect(calibration([entry, item(0.05, 0.1)])).toEqual({
      warning: ['Invalid ultrasound calibration', expect.any(String)],
    });
  });
});

describe('unitToMm', () => {
  it('returns 10 for centimetres (code 3)', () => {
    expect(unitToMm(US_UNIT_CENTIMETERS)).toBe(10);
  });

  it('returns undefined for non-spatial unit codes', () => {
    [0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12].forEach((code) => {
      expect(unitToMm(code)).toBeUndefined();
    });
  });
});
