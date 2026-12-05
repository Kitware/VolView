import { describe, expect, it } from 'vitest';
import type { DicomDataset } from '../../metadata/dicomDataset';
import { getFrameTag } from '../../metadata/functionalGroups';
import { readGeometryFacts, readInstanceDetails } from '../instanceFacts';
import {
  planDicomCollections,
  IRREGULAR_VOLUME_WARNING,
  NONPARALLEL_SLICES_WARNING,
  REPEATED_POSITIONS_WARNING,
  UNREADABLE_FRAME_GEOMETRY_WARNING,
} from '../planDicomCollections';
import {
  ctShared,
  enhanced,
  groups,
  positioned,
  sequence,
  sharedPlaneTemporal,
  tags,
} from '../../volume/__tests__/enhancedFixture';
import { allocateVolume } from '../../volume/allocateVolume';
import { instanceFor } from '@/tests/dicomDataset';
import { plannedUpdate } from '@/tests/dicomVolumeFixtures';

const volumeOf = (metadata: DicomDataset) =>
  allocateVolume(plannedUpdate([instanceFor(metadata)]));

const measures = (spacing: string) =>
  sequence('00289110', [tags({ '00280030': spacing })]);
const orientation = (cosines: string) =>
  sequence('00209116', [tags({ '00200037': cosines })]);

const collectionOf = (metadata: DicomDataset) =>
  planDicomCollections({
    seriesKey: 'frames',
    instances: [readInstanceDetails(metadata).facts],
  })[0];

describe('multiframe geometry', () => {
  it('reads exact macro paths without changing raw tags or importing referenced-image geometry', () => {
    const metadata = enhanced(ctShared(), [positioned('1\\2\\3')], {
      '00280030': '9\\9',
    });
    metadata.elements.push(
      sequence('00081140', [tags({ '00200037': '0\\1\\0\\0\\0\\1' })])
    );
    const before = JSON.stringify(metadata);
    expect(readGeometryFacts(metadata)).toEqual({
      orientation: [-1, 0, 0, 0, 1, 0],
      position: [1, 2, 3],
      pixelSpacing: [0.388672, 0.388672],
    });
    expect(getFrameTag(metadata, '00280030')).toBe('.388672\\.388672');
    expect(JSON.stringify(metadata)).toBe(before);
    const rootOnly = tags({ '00280030': '2\\3' });
    rootOnly.elements.push(
      sequence('00081140', [tags({ '00200037': '0\\1\\0\\0\\0\\1' })])
    );
    expect(readGeometryFacts(rootOnly).orientation).toBeUndefined();
  });

  it('plans shared-plane temporal frames as irregular, with a warning', () => {
    const metadata = sharedPlaneTemporal();
    const collection = collectionOf(metadata);
    expect(collection.reconstruction.kind).toBe('irregular');
    expect(collection.warnings).toContain(UNREADABLE_FRAME_GEOMETRY_WARNING);
  });

  it('keeps an unreadable frame geometry warning for a lone multiframe source', () => {
    const metadata = enhanced(
      ctShared(),
      [1, 2].map((index) =>
        groups([sequence('00209111', [tags({ '00209057': String(index) })])])
      )
    );
    const collection = collectionOf(metadata);
    expect(collection.reconstruction).toMatchObject({
      kind: 'irregular',
      reason: 'unreadable-geometry',
    });
    expect(collection.warnings).toContain(UNREADABLE_FRAME_GEOMETRY_WARNING);
  });

  it('plans an OCT whose frames carry no positions as one raster, without a warning', () => {
    const metadata = enhanced(ctShared(), [groups([]), groups([])], {
      '00080060': 'OPT',
    });
    const collection = collectionOf(metadata);
    expect(collection.reconstruction).toEqual({ kind: 'regular' });
    expect(collection.warnings).toEqual([]);
  });

  it('keeps the frame geometry warning for an OCT whose frames are no one stack', () => {
    const metadata = enhanced(
      ctShared(),
      [1, 2].map((index) =>
        groups([sequence('00209111', [tags({ '00209056': String(index) })])])
      ),
      { '00080060': 'OPT' }
    );
    expect(collectionOf(metadata).warnings).toContain(
      UNREADABLE_FRAME_GEOMETRY_WARNING
    );
  });

  it.each([
    [[0, 1, 3], 'uneven-slice-spacing', IRREGULAR_VOLUME_WARNING],
    [[0, 0, 2], 'repeated-position', REPEATED_POSITIONS_WARNING],
  ] as const)(
    'reports intra-instance geometry %s',
    (positions, reason, warning) => {
      const metadata = enhanced(
        ctShared(),
        positions.map((z) => positioned(`0\\0\\${z}`))
      );
      const collection = collectionOf(metadata);
      expect(collection.reconstruction).toMatchObject({
        kind: 'irregular',
        reason,
      });
      expect(collection.warnings).toContain(warning);
    }
  );

  // Within the orientation tolerance, 0.01 rad leans a 100mm frame by a mm.
  it.each([
    [0.0005, []],
    [0.01, [NONPARALLEL_SLICES_WARNING]],
    [0.1, [UNREADABLE_FRAME_GEOMETRY_WARNING]],
  ])(
    'warns once about a frame tilted %s rad off the first',
    (tilt, warnings) => {
      const leaning = positioned('0\\0\\2');
      leaning.elements.push(
        sequence('00209116', [
          tags({
            '00200037': `-1\\0\\0\\0\\${Math.cos(tilt)}\\${Math.sin(tilt)}`,
          }),
        ])
      );
      const metadata = enhanced(
        ctShared(),
        [positioned('0\\0\\0'), positioned('0\\0\\1'), leaning],
        { '00280010': '256', '00280011': '256' }
      );

      const collection = collectionOf(metadata);

      expect(collection.warnings).toEqual(warnings);
    }
  );

  it('reports more declared frames than per-frame groups as unreadable, however many are declared', () => {
    const metadata = enhanced(
      ctShared(),
      [0, 1].map((z) => positioned(`0\\0\\${z}`)),
      { '00280008': String(2 ** 32) }
    );
    expect(collectionOf(metadata).reconstruction).toMatchObject({
      kind: 'irregular',
      reason: 'unreadable-geometry',
    });
  });

  it('does not report normal segment-major SEG frames as an irregular volume', () => {
    const metadata = enhanced(
      ctShared(),
      [0, 1, 0, 1].map((z) => positioned(`0\\0\\${z}`)),
      { '00080060': 'SEG' }
    );
    expect(collectionOf(metadata).warnings).toEqual([]);
  });

  it.each([
    ['0.0104\\0', 1],
    ['0.0104\\NaN', 1],
    ['0.0104', 0.0104],
    [undefined, 1],
  ])(
    'keeps frames with Pixel Spacing %s a regular stack, defaulting the unknown axis',
    (spacing, columnSpacing) => {
      const metadata = enhanced(
        groups([
          ...(spacing === undefined ? [] : [measures(spacing)]),
          orientation('1\\0\\0\\0\\1\\0'),
        ]),
        [0, 0.2, 0.4].map((z) => positioned(`0\\0\\${z}`))
      );
      const collection = collectionOf(metadata);
      expect(collection.reconstruction).toEqual({
        kind: 'regular',
        sliceSpacing: 0.2,
      });
      expect(collection.warnings).toEqual([]);
      const row = spacing === undefined ? 1 : 0.0104;
      expect(volumeOf(metadata).spacing).toEqual([columnSpacing, row, 0.2]);
    }
  );

  it.each([
    ['missing', groups([measures('0.0104\\0.02')])],
    ['blank', groups([measures('0.0104\\0.02'), orientation('   ')])],
  ])(
    'plans unpositioned OCT frames whose orientation is %s as one raster on default axes',
    (_label, shared) => {
      const metadata = enhanced(shared, [groups([]), groups([])], {
        '00080060': 'OPT',
        '00180088': '0.2',
      });
      expect(collectionOf(metadata).reconstruction).toEqual({
        kind: 'regular',
      });
      expect(collectionOf(metadata).warnings).toEqual([]);
      const volume = volumeOf(metadata);
      expect(volume.direction).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
      expect(volume.spacing).toEqual([0.02, 0.0104, 0.2]);
    }
  );

  it.each(['frame', 'top level'])(
    'reads the %s orientation under a blank shared one',
    (fallback) => {
      const cosines = '0\\1\\0\\0\\0\\1';
      const frame = groups(fallback === 'frame' ? [orientation(cosines)] : []);
      const metadata = enhanced(
        groups([measures('0.0104\\0.02'), orientation('  ')]),
        [frame, groups([])],
        {
          '00080060': 'OPT',
          ...(fallback === 'top level' ? { '00200037': cosines } : {}),
        }
      );
      expect(collectionOf(metadata).reconstruction.kind).toBe('regular');
      expect(volumeOf(metadata).direction.slice(0, 6)).toEqual([
        0, 1, 0, 0, 0, 1,
      ]);
    }
  );

  it('keeps positioned frames without an orientation unreadable', () => {
    const metadata = enhanced(
      groups([measures('0.0104\\0.02')]),
      [0, 0.2].map((z) => positioned(`0\\0\\${z}`)),
      { '00080060': 'OPT' }
    );
    expect(collectionOf(metadata).reconstruction).toMatchObject({
      kind: 'irregular',
      reason: 'unreadable-geometry',
    });
  });
});
