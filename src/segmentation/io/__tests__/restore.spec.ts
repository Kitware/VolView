import { describe, expect, it } from 'vitest';
import vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import vtkLabelMap from '@/src/vtk/LabelMap';
import type { PlannedMask } from '@/src/io/import/labelmapImports';
import { fullExtent, type Extent3D } from '@/src/segmentation/geometry';
import { prepareRestoreBindings } from '@/src/segmentation/io/restore';

type Vector3 = [number, number, number];

// A head MRA as VolView before 9.1.0 saved it: cosines kept as printed in the
// header, so the column and slice axes are a little longer than unit.
const DIMENSIONS: Vector3 = [512, 512, 83];
const ORIGIN: Vector3 = [-101.2046, -100.7354, -51.6555];
const MAIN_DIRECTION = [
  1, 0.00115223, -0.00133196, -0.00114403, 1, 0.00614392, 0.0013390391832217574,
  -0.00614239601418376, 1.000001311302185,
];
const MAIN_SPACING: Vector3 = [0.390625, 0.390625, 1.2000237313528554];
// The same series as loaded now: unit cosines, slice spacing re-derived.
const DIRECTION = [
  0.9999984491279006, 0.001152228213038641, -0.0013319579343003985,
  -0.0011440076597175992, 0.9999804722932082, 0.006143800023331688,
  0.0013390109839385488, -0.006142266725004386, 0.9999802396092953,
];
const SPACING: Vector3 = [0.390625, 0.390625, 1.200023712746475];

const EXTENT = fullExtent(DIMENSIONS);

/** Restores the one mask of a session whose image `saved` loaded as `parent`. */
function restoreOne(
  mask: PlannedMask,
  labelmap: vtkLabelMap,
  parent: vtkImageData,
  hasSavedGrid: (id: string) => boolean = () => false
) {
  return prepareRestoreBindings({
    segmentations: [{ parentImage: 'saved', masks: [mask] }],
    dataIDMap: { saved: 'loaded' },
    loaded: new Map([[mask, labelmap]]),
    label: ({ name }) => name,
    getParentImage: () => parent,
    hasSavedGrid,
  });
}

function restoreMaskAt(origin: Vector3) {
  const parent = vtkImageData.newInstance({
    origin: ORIGIN,
    spacing: SPACING,
    direction: DIRECTION,
  });
  parent.setDimensions(DIMENSIONS);
  const labelmap = vtkLabelMap.newInstance({
    origin,
    spacing: MAIN_SPACING,
    direction: MAIN_DIRECTION,
  });
  labelmap.setDimensions(DIMENSIONS);
  const mask: PlannedMask = {
    segmentId: 'vessels',
    name: 'Vessels',
    labelmap: { path: 'vessels.seg.vti', extent: EXTENT },
  };
  const { acceptedBindings, skipped } = restoreOne(mask, labelmap, parent);
  return { accepted: acceptedBindings.has(mask), skipped };
}

describe('restoring a mask saved before 9.1.0', () => {
  it('places a mask whose saved cosines were not unit length', () => {
    expect(restoreMaskAt(ORIGIN)).toEqual({ accepted: true, skipped: [] });
  });

  it('still refuses the same mask half a voxel away', () => {
    const moved: Vector3 = [
      ORIGIN[0] + MAIN_SPACING[0] / 2,
      ORIGIN[1],
      ORIGIN[2],
    ];
    expect(restoreMaskAt(moved)).toEqual({
      accepted: false,
      skipped: [
        {
          name: 'Vessels',
          reason:
            "its image's size, position or orientation changed since it was saved",
        },
      ],
    });
  });
});

// An Enhanced MR multi-frame file with per-frame positions: before 9.1.0
// VolView put it at the origin, 1 mm apart and unrotated.
describe('restoring a mask saved on the placeholder grid before 9.1.0', () => {
  const PLACEHOLDER = {
    origin: [0, 0, 0] as Vector3,
    spacing: [1, 1, 1] as Vector3,
    direction: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  };
  const PARENT_DIMENSIONS: Vector3 = [384, 384, 19];
  const MOVED = {
    origin: [-117.9, -85.1, 12.8] as Vector3,
    spacing: [0.5, 0.5, 4.5] as Vector3,
    direction: [1, 0, 0, 0, 0.9703, -0.2419, 0, 0.2419, 0.9703],
  };
  const REFUSED = {
    accepted: false,
    extent: undefined,
    skipped: [
      {
        name: 'Prostate',
        reason:
          "its image's size, position or orientation changed since it was saved",
      },
    ],
  };

  function restore({
    maskGrid = PLACEHOLDER,
    maskDimensions = PARENT_DIMENSIONS,
    extent = fullExtent(maskDimensions),
    savedGrid = false,
  }: {
    maskGrid?: typeof PLACEHOLDER;
    maskDimensions?: Vector3;
    extent?: Extent3D;
    savedGrid?: boolean;
  } = {}) {
    const parent = vtkImageData.newInstance(MOVED);
    parent.setDimensions(PARENT_DIMENSIONS);
    const labelmap = vtkLabelMap.newInstance(maskGrid);
    labelmap.setDimensions(maskDimensions);
    const mask: PlannedMask = {
      segmentId: 'prostate',
      name: 'Prostate',
      labelmap: { path: 'prostate.seg.vti', extent },
    };
    const { acceptedBindings, skipped } = restoreOne(
      mask,
      labelmap,
      parent,
      (id) => savedGrid && id === 'saved'
    );
    return {
      accepted: acceptedBindings.has(mask),
      extent: acceptedBindings.get(mask)?.extent,
      skipped,
      parent,
      labelmap,
    };
  }

  const outcome = (options: Parameters<typeof restore>[0]) => {
    const { accepted, extent, skipped } = restore(options);
    return { accepted, extent, skipped };
  };

  // Main saved a painted mask bounded to the voxels it covered, with its
  // origin at the low corner of that box on the placeholder grid.
  const BOUNDED_EXTENT: Extent3D = [100, 149, 200, 219, 5, 7];
  const BOUNDED = {
    maskGrid: { ...PLACEHOLDER, origin: [100, 200, 5] as Vector3 },
    maskDimensions: [50, 20, 3] as Vector3,
    extent: BOUNDED_EXTENT,
  };

  it('places a whole-image mask by index when the session recorded no grid', () => {
    expect(outcome({})).toEqual({
      accepted: true,
      extent: [0, 383, 0, 383, 0, 18],
      skipped: [],
    });
  });

  it('refuses it when the session recorded the image grid', () => {
    expect(outcome({ savedGrid: true })).toEqual(REFUSED);
  });

  it('refuses a placeholder mask whose origin is not its extent corner', () => {
    expect(
      outcome({
        maskDimensions: [384, 384, 10],
        extent: [0, 383, 0, 383, 5, 14],
      })
    ).toEqual(REFUSED);
  });

  it.each([
    [
      'spaced otherwise than the placeholder',
      { spacing: [1, 1, 1.2] as Vector3 },
    ],
    [
      'rotated from the placeholder',
      { direction: [1, 0, 0, 0, 0, -1, 0, 1, 0] },
    ],
  ])('refuses a whole-image mask on a grid %s', (_, change) => {
    expect(outcome({ maskGrid: { ...PLACEHOLDER, ...change } })).toEqual(
      REFUSED
    );
  });

  it('places a bounded mask by index at its extent', () => {
    const { accepted, extent, skipped, parent, labelmap } = restore(BOUNDED);

    expect({ accepted, extent, skipped }).toEqual({
      accepted: true,
      extent: BOUNDED_EXTENT,
      skipped: [],
    });
    // The mask's first voxel now sits on the parent voxel its extent names.
    const world = (image: vtkImageData, index: Vector3) =>
      Array.from(image.indexToWorld(index, [0, 0, 0])).map((value) =>
        value.toFixed(6)
      );
    expect(world(labelmap, [0, 0, 0])).toEqual(world(parent, [100, 200, 5]));
    expect(world(labelmap, [49, 19, 2])).toEqual(world(parent, [149, 219, 7]));
    expect(Array.from(labelmap.getDirection())).toEqual(MOVED.direction);
  });

  it('refuses a bounded placeholder mask whose extent leaves the image', () => {
    expect(
      outcome({
        maskGrid: { ...PLACEHOLDER, origin: [100, 200, 17] },
        maskDimensions: [50, 20, 3],
        extent: [100, 149, 200, 219, 17, 19],
      })
    ).toEqual({
      accepted: false,
      extent: undefined,
      skipped: [{ name: 'Prostate', reason: 'extent leaves the parent image' }],
    });
  });

  it('refuses a bounded placeholder mask when the session recorded the grid', () => {
    expect(outcome({ ...BOUNDED, savedGrid: true })).toEqual(REFUSED);
  });
});
