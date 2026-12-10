import { describe, expect, it } from 'vitest';
import { datasetFromTags } from '@/tests/dicomDataset';
import { readGeometryFacts } from '../../collections/instanceFacts';
import { getDatasetTag } from '../datasetAccess';
import { readPixelSpacing } from '../spatialMetadata';

const spacingDataset = (value: string) =>
  datasetFromTags([['00280030', value]]);

describe('single-value PixelSpacing display compatibility', () => {
  it.each([
    ['0.5', 0.5],
    ['0.0104', 0.0104],
    [' 2.5\u0000', 2.5],
  ] as const)('displays %s as square pixels', (raw, value) => {
    const dataset = spacingDataset(raw);

    expect(readPixelSpacing(dataset)).toEqual([value, value]);
    expect(readGeometryFacts(dataset).pixelSpacing).toBeUndefined();
    expect(getDatasetTag(dataset, '00280030')).toBe(String(value));
  });

  it.each(['0', '-0.5', 'NaN', 'Infinity', '0x10', ''])(
    'does not use %s as display spacing',
    (raw) => {
      expect(readPixelSpacing(spacingDataset(raw))).toEqual([1, 1]);
    }
  );
});

describe('PixelSpacing per axis', () => {
  it.each([
    ['0.5\\0.25', [0.25, 0.5]],
    ['0x10\\0.25', [0.25, 1]],
    ['0.5\\Infinity', [1, 0.5]],
    [' 0.5 \\ 0.25\0', [0.25, 0.5]],
  ] as const)('reads %j as column and row spacing', (raw, spacing) => {
    expect(readPixelSpacing(spacingDataset(raw))).toEqual(spacing);
  });
});
