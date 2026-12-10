// Sessions saved by VolView main, before the DICOM loader moved into
// src/dicom. Each has a ruler, a rectangle, a polygon, a painted mask, a crop
// and a window on its image, and names its image file by URL. Each is kept
// unpacked, as the text files of its archive, in a directory of
// tests/fixtures/sessions-from-main named for it, and zipped again here.
// main-grids.json holds the grid main put each image on.
//
// A session restored here is saved again and compared with the one main
// saved. If the image is on main's grid and the shapes, masks, crop, slices
// and windows are unchanged, everything is on the same voxels as on main.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test, expect } from '../fixtures';
import { FIXTURES, TEMP_DIR } from '../e2eRun';
import { GENERATED_CORPUS } from '../fixtures/dicom-pages/generatedCorpus';
import type { VolViewPage } from '../pageobjects/volview.page';
import type { Scratch } from '../scratch';
import type { SegmentationUtils } from './segmentationTestUtils';
import { gridsCoincide, type Grid } from '@/src/io/state-file/savedGrid';
import {
  packSession,
  readSavedScene,
  type SavedScene,
} from './session-from-main-files';

const SESSIONS = path.join(FIXTURES, 'sessions-from-main');
const MAIN_GRIDS: Record<string, Grid> = JSON.parse(
  fs.readFileSync(path.join(SESSIONS, 'main-grids.json'), 'utf8')
);

// Generated corpus files the sessions name, written for each run.
const GENERATED: Record<string, string> = {
  'dicom-corpus-generated-oct-spacing-between-slices.dcm':
    'oct-spacing-between-slices',
  'dicom-corpus-generated-oct-slice-thickness-only.dcm':
    'oct-slice-thickness-only',
};

/** Sessions whose image loads on the grid main put it on. */
const SAME_GRID = [
  // A single CT slice and a single MR slice. Slice Thickness now spaces the
  // one slice, which moves no voxel.
  'ct-single-frame',
  'mr-single-frame',
  // An oblique MR series of 19 files.
  'mr-series',
  // An Enhanced MR multi-frame file. It has no plane positions, so both
  // builds put it at the origin.
  'mr-enhanced',
  'oct-retinal',
  'oct-spacing-between-slices',
  // An ultrasound clip, with a ruler on its third frame.
  'us-clip',
];

/**
 * Sessions whose image now loads on another grid. A session from main
 * records no grid, so its shapes, crop and views restore unchecked, as they
 * did before. They may be off target. Its mask records where its voxels
 * were, so it is skipped with a notice.
 */
const MOVED_GRID = [
  // Placed by its patient geometry; main put it at the origin, unrotated.
  'nm',
  // Slices step by Slice Thickness; main stepped them 1 mm.
  'oct-slice-thickness-only',
];

/**
 * Sessions whose image main put at the origin, 1 mm apart and unrotated, and
 * that now loads on another grid. A mask on that placeholder grid names its
 * voxels by index, so it restores on the voxels main painted.
 */
const PLACEHOLDER_GRID = [
  // Spaced by its centimeter region; main spaced it 1 mm.
  'us-region-units',
];

const SHAPE_ROW = '[data-testid="segment-shape-row"]';

type Fixtures = {
  volview: VolViewPage;
  segmentation: SegmentationUtils;
  scratch: Scratch;
};

/** Opens a session and waits until its shapes, the last part it restores, are listed. */
async function restore(
  { volview, segmentation, scratch }: Fixtures,
  name: string,
  bytes: Uint8Array,
  shapes: number
) {
  scratch.writeFile(name, bytes);
  await volview.open(`?urls=[tmp/${name}]`);
  await volview.waitForViews();
  await segmentation.openSegmentShapes();
  await expect(volview.views2D.page().locator(SHAPE_ROW)).toHaveCount(shapes);
}

const saveScene = async ({ volview, scratch }: Fixtures) => {
  const file = scratch.path(await volview.saveSession());
  return { file, scene: await readSavedScene(file) };
};

/** Numbers within `tolerance`, everything else equal. */
function expectClose(actual: unknown, expected: unknown, tolerance = 1e-6) {
  if (typeof expected === 'number') {
    expect(Math.abs((actual as number) - expected)).toBeLessThanOrEqual(
      tolerance
    );
  } else if (expected && typeof expected === 'object') {
    expect(Object.keys(actual as object).sort()).toEqual(
      Object.keys(expected).sort()
    );
    Object.entries(expected).forEach(([key, value]) =>
      expectClose((actual as Record<string, unknown>)[key], value, tolerance)
    );
  } else {
    expect(actual).toEqual(expected);
  }
}

const onMainGrid = (scene: SavedScene, id: string) =>
  gridsCoincide(scene.grid!, MAIN_GRIDS[id]) &&
  gridsCoincide(MAIN_GRIDS[id], scene.grid!);

/** Opens the session main saved for `id` and returns what it holds. */
async function restoreFromMain(fixtures: Fixtures, id: string) {
  const bytes = await packSession(path.join(SESSIONS, id));
  const saved = await readSavedScene(bytes);
  await restore(
    fixtures,
    `from-main-${id}.volview.zip`,
    bytes,
    saved.shapes.length
  );
  return saved;
}

test.describe('Sessions saved by VolView main', () => {
  test.beforeAll(async () => {
    for (const [file, generator] of Object.entries(GENERATED))
      fs.writeFileSync(
        path.join(TEMP_DIR, file),
        await GENERATED_CORPUS[generator]()
      );
  });

  for (const id of SAME_GRID) {
    test(`${id} restores on the voxels main showed`, async ({
      volview,
      segmentation,
      scratch,
    }) => {
      const fixtures = { volview, segmentation, scratch };
      const saved = await restoreFromMain(fixtures, id);
      expect(await volview.getNotificationsCount()).toEqual(0);
      const { file, scene } = await saveScene(fixtures);

      expect(onMainGrid(scene, id)).toBe(true);
      expectClose(scene.shapes, saved.shapes);
      expectClose(scene.crop, saved.crop);
      expectClose(scene.views, saved.views);
      expect(scene.masks).toEqual(saved.masks);
      expect(Object.keys(scene.masks)).toHaveLength(id === 'us-clip' ? 0 : 1);

      // Saved here, the session records the grid, which the restore checks.
      await restore(
        fixtures,
        `again-${id}.volview.zip`,
        fs.readFileSync(file),
        saved.shapes.length
      );
      expect(await volview.getNotificationsCount()).toEqual(0);
      const again = await saveScene(fixtures);
      expectClose(again.scene, scene);
    });
  }

  for (const id of MOVED_GRID) {
    test(`${id} restores its shapes unchecked and skips its mask`, async ({
      page,
      volview,
      segmentation,
      scratch,
    }) => {
      const fixtures = { volview, segmentation, scratch };
      const saved = await restoreFromMain(fixtures, id);
      expect(await volview.getNotificationTitles()).toEqual([
        'Some scene content could not be restored',
      ]);
      await page.locator('.message-center .warn-message').click();
      await expect(page.locator('.message-center .details')).toContainText(
        "- labelmap: Segment 1 (its image's size, position or orientation changed since it was saved)"
      );
      await page.keyboard.press('Escape');
      await expect(page.locator('.message-center')).toBeHidden();
      const { scene } = await saveScene(fixtures);

      expect(onMainGrid(scene, id)).toBe(false);
      expect(scene.masks).toEqual({});
      expectClose(scene.shapes, saved.shapes);
      expectClose(scene.crop, saved.crop);
    });
  }

  for (const id of PLACEHOLDER_GRID) {
    test(`${id} restores its shapes unchecked and its mask by index`, async ({
      volview,
      segmentation,
      scratch,
    }) => {
      const fixtures = { volview, segmentation, scratch };
      const saved = await restoreFromMain(fixtures, id);
      expect(await volview.getNotificationsCount()).toEqual(0);
      const { scene } = await saveScene(fixtures);

      expect(onMainGrid(scene, id)).toBe(false);
      // The same voxel indices main painted.
      expect(Object.keys(saved.masks)).toHaveLength(1);
      expect(scene.masks).toEqual(saved.masks);
      expectClose(scene.shapes, saved.shapes);
      expectClose(scene.crop, saved.crop);
    });
  }
});
