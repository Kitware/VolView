import { describe, expect, it } from 'vitest';

import { migrateManifest } from '@/src/io/state-file/migrations';
import { ManifestSchema } from '@/src/io/state-file/schema';

const GRID = {
  dimensions: [4, 3, 2],
  origin: [1, 2, 3],
  spacing: [0.5, 0.5, 2],
  direction: [1, 0, 0, 0, 1, 0, 0, 0, 1],
};

const migrate = (version: string, datasets: unknown[]) =>
  migrateManifest(
    JSON.stringify({
      version,
      dataSources: [{ id: 1, type: 'uri', uri: '/tmp/a.dcm' }],
      datasets,
    })
  );

describe('9.0.0 -> 9.1.0 migration', () => {
  it('stamps the version and leaves the datasets without grids', () => {
    const { manifest } = migrate('9.0.0', [{ id: 'a', dataSourceId: 1 }]);
    expect(manifest.version).toBe('9.1.0');
    expect(ManifestSchema.parse(manifest).datasets).toEqual([
      { id: 'a', dataSourceId: 1 },
    ]);
  });

  it('keeps the grids a 9.1.0 session recorded', () => {
    const { manifest } = migrate('9.1.0', [
      { id: 'a', dataSourceId: 1, grid: GRID },
    ]);
    expect(ManifestSchema.parse(manifest).datasets).toEqual([
      { id: 'a', dataSourceId: 1, grid: GRID },
    ]);
  });

  it('drops a grid that could not hold voxels and keeps the session', () => {
    const gridAfterParse = (grid: unknown) =>
      ManifestSchema.parse(
        migrate('9.1.0', [{ id: 'a', dataSourceId: 1, grid }]).manifest
      ).datasets?.[0].grid;
    const negative = { ...GRID, spacing: [-0.5, 0.5, 2] };
    expect(gridAfterParse(negative)).toEqual(negative);
    expect(gridAfterParse({ ...GRID, spacing: [0.5, 0, 2] })).toBeUndefined();
    expect(gridAfterParse({ ...GRID, dimensions: [4, 0, 2] })).toBeUndefined();
    expect(
      gridAfterParse({ ...GRID, dimensions: [4, 1.5, 2] })
    ).toBeUndefined();
    expect(gridAfterParse({ ...GRID, spacing: [0.5, 0.5] })).toBeUndefined();
    expect(gridAfterParse({ ...GRID, origin: [1, null, 3] })).toBeUndefined();
    expect(gridAfterParse('not a grid')).toBeUndefined();
  });
});
