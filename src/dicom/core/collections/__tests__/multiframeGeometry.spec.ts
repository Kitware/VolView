import { describe, expect, it } from 'vitest';
import type { DicomDataset } from '../../metadata/dicomDataset';
import { getFrameTag } from '../../metadata/functionalGroups';
import { readGeometryFacts, readInstanceFacts } from '../instanceFacts';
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
  measures,
  oriented,
  positioned,
  sequence,
  sharedPlaneTemporal,
  tags,
} from '../../volume/__tests__/enhancedFixture';
import { allocateVolume } from '../../volume/allocateVolume';
import { OPHTHALMIC_BSCAN_ANALYSIS_SOP } from '../../metadata/ophthalmic';
import { SOP_CLASS_RT_DOSE } from '../../metadata/dicomTags';
import { instanceFor } from '@/tests/dicomDataset';
import { plannedUpdate } from '@/tests/dicomVolumeFixtures';

const volumeOf = (metadata: DicomDataset) =>
  allocateVolume(plannedUpdate([instanceFor(metadata)]));

const collectionOf = (metadata: DicomDataset) =>
  planDicomCollections({
    seriesKey: 'frames',
    instances: [readInstanceFacts(metadata)],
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

  it.each([
    ['an OCT', { '00080060': 'OPT' }],
    [
      'a B-scan volume analysis',
      {
        '00080016': OPHTHALMIC_BSCAN_ANALYSIS_SOP,
        '00080060': 'OPTBSV',
      },
    ],
  ])(
    'plans %s whose frames carry no positions as one raster, without a warning',
    (_name, root) => {
      const metadata = enhanced(ctShared(), [groups([]), groups([])], root);
      const collection = collectionOf(metadata);
      expect(collection.reconstruction).toEqual({ kind: 'regular' });
      expect(collection.warnings).toEqual([]);
    }
  );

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
        oriented(`-1\\0\\0\\0\\${Math.cos(tilt)}\\${Math.sin(tilt)}`)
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
          oriented('1\\0\\0\\0\\1\\0'),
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
    ['blank', groups([measures('0.0104\\0.02'), oriented('   ')])],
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
      const frame = groups(fallback === 'frame' ? [oriented(cosines)] : []);
      const metadata = enhanced(
        groups([measures('0.0104\\0.02'), oriented('  ')]),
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

const frameIncrementPointer = (group: number, element: number) => ({
  tag: '00280009',
  group: 0x0028,
  element: 0x0009,
  vr: 'AT',
  values: { kind: 'attributeTag' as const, values: [{ group, element }] },
});

/** An RT Dose whose frames step along these Grid Frame Offset Vector values. */
function doseGrid(
  offsets: string,
  root: Record<string, string> = {},
  pointer: ReturnType<
    typeof frameIncrementPointer
  > | null = frameIncrementPointer(0x3004, 0x000c)
) {
  const metadata = tags({
    '00080016': SOP_CLASS_RT_DOSE,
    '00080060': 'RTDOSE',
    '00280008': String(offsets.split('\\').length),
    '00280010': '2',
    '00280011': '2',
    '00280100': '32',
    '00280101': '32',
    '00200032': '4\\5\\6',
    '00200037': '1\\0\\0\\0\\1\\0',
    '00280030': '2\\3',
    '3004000C': offsets,
    '3004000E': '1e-6',
    ...root,
  });
  if (pointer) metadata.elements.push(pointer);
  return metadata;
}

// Without the pointer, and with one naming a tag other than the offset vector.
const POINTER_CASES: Array<
  [string, ReturnType<typeof frameIncrementPointer> | null]
> = [
  ['without a Frame Increment Pointer', null],
  [
    'whose Frame Increment Pointer names another tag',
    frameIncrementPointer(0x0018, 0x1063),
  ],
];

const framePositions = (metadata: DicomDataset) =>
  [0, 1, 2].map((frame) => readGeometryFacts(metadata, frame).position);

describe('Grid Frame Offset Vector', () => {
  it('places relative offsets along the slice normal from Image Position (Patient)', () => {
    // A sagittal grid, whose row and column cross to minus x.
    const metadata = doseGrid('0\\2.5\\5', {
      '00200037': '0\\1\\0\\0\\0\\-1',
    });

    expect(framePositions(metadata)).toEqual([
      [4, 5, 6],
      [1.5, 5, 6],
      [-1, 5, 6],
    ]);
    const collection = collectionOf(metadata);
    expect(collection.reconstruction).toEqual({
      kind: 'regular',
      sliceSpacing: 2.5,
    });
    expect(collection.warnings).toEqual([]);
    const volume = volumeOf(metadata);
    expect(volume.origin).toEqual([4, 5, 6]);
    expect(volume.direction).toEqual([0, 1, 0, 0, 0, -1, -1, 0, 0]);
    expect(volume.spacing).toEqual([3, 2, 2.5]);
  });

  it('stacks decreasing relative offsets against the slice normal', () => {
    const metadata = doseGrid('-0\\-2.5\\-5');

    expect(framePositions(metadata)).toEqual([
      [4, 5, 6],
      [4, 5, 3.5],
      [4, 5, 1],
    ]);
    const volume = volumeOf(metadata);
    expect(volume.origin).toEqual([4, 5, 6]);
    // Negating the normal's zero components leaves negative zeros.
    expect(volume.direction.map((value) => value + 0)).toEqual([
      1, 0, 0, 0, 1, 0, 0, 0, -1,
    ]);
    expect(volume.spacing).toEqual([3, 2, 2.5]);
  });

  it('reads absolute offsets as patient z under the identity orientation', () => {
    const metadata = doseGrid('6\\8\\10');

    expect(framePositions(metadata)).toEqual([
      [4, 5, 6],
      [4, 5, 8],
      [4, 5, 10],
    ]);
    expect(collectionOf(metadata).reconstruction).toEqual({
      kind: 'regular',
      sliceSpacing: 2,
    });
  });

  it.each([
    [
      'absolute offsets under another orientation',
      '6\\8\\10',
      { '00200037': '1\\0\\0\\0\\0\\-1' },
    ],
    ['a first offset that is neither zero nor patient z', '1\\3\\5', {}],
    ['fewer offsets than frames', '0\\2', { '00280008': '3' }],
    ['an unreadable offset', '0\\2\\x', {}],
  ])(
    'leaves frames unplaced, with a warning, for %s',
    (_name, offsets, root) => {
      const metadata = doseGrid(offsets, root);

      expect(framePositions(metadata)).toEqual([
        [4, 5, 6],
        [4, 5, 6],
        [4, 5, 6],
      ]);
      const collection = collectionOf(metadata);
      expect(collection.reconstruction).toMatchObject({
        kind: 'irregular',
        reason: 'unreadable-geometry',
      });
      expect(collection.warnings).toEqual([UNREADABLE_FRAME_GEOMETRY_WARNING]);
    }
  );

  it.each(POINTER_CASES)(
    'reads the offsets of an RT Dose %s',
    (_name, pointer) => {
      const metadata = doseGrid('0\\2.5\\5', {}, pointer);

      expect(framePositions(metadata)).toEqual([
        [4, 5, 6],
        [4, 5, 8.5],
        [4, 5, 11],
      ]);
      const collection = collectionOf(metadata);
      expect(collection.reconstruction).toEqual({
        kind: 'regular',
        sliceSpacing: 2.5,
      });
      expect(collection.warnings).toEqual([]);
      expect(volumeOf(metadata).spacing).toEqual([3, 2, 2.5]);
    }
  );

  it('stacks an RT Dose without an offset vector as any multi-frame image', () => {
    const metadata = doseGrid('0\\2.5\\5', {}, null);
    metadata.elements = metadata.elements.filter(
      ({ tag }) => tag !== '3004000C'
    );

    expect(readInstanceFacts(metadata).frameReconstruction).toBeUndefined();
    expect(collectionOf(metadata).warnings).toEqual([]);
  });

  it.each(POINTER_CASES)(
    'ignores a stray offset vector in another multi-frame image %s',
    (_name, pointer) => {
      const metadata = doseGrid(
        '0\\2.5\\5',
        { '00080016': '1.2.840.10008.5.1.4.1.1.7.3', '00080060': 'OT' },
        pointer
      );

      expect(framePositions(metadata)[2]).toEqual([4, 5, 6]);
      expect(readInstanceFacts(metadata).frameReconstruction).toBeUndefined();
    }
  );
});
