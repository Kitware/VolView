import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import type { Locator, Page } from '@playwright/test';
import { test, expect } from '../fixtures';
import {
  waitForTransitions,
  type VolViewPage,
} from '../pageobjects/volview.page';
import type { Utils } from './utils';
import { GENERATED_CORPUS } from '../fixtures/dicom-pages/generatedCorpus';
import {
  buildSyntheticDicom,
  combine,
  elementHeader,
  encapsulatedPixelData,
  newUid,
  part10File,
  rawElement,
  RLE_LOSSLESS,
  sequenceItem,
  SOP_CLASS_MR,
  stripFileMeta,
  type SyntheticSliceOptions,
  toImplicitVr,
  undefinedLengthUnknown,
  uniformRleFrame,
} from './syntheticDicom';
import { nativePixelDicom } from '../nativePixelDicom';

const AXIAL = [1, 0, 0, 0, 1, 0] as const;

/** One axial slice at the origin in its own study and series. */
const slice = (overrides: Partial<SyntheticSliceOptions> = {}) =>
  buildSyntheticDicom({
    studyUid: newUid(),
    seriesUid: newUid(),
    sopUid: newUid(),
    instanceNumber: 1,
    imageOrientationPatient: AXIAL,
    imagePositionPatient: [0, 0, 0],
    ...overrides,
  });

/**
 * An MR file from `buildSyntheticDicom` for `sopUid`, with its trailing
 * native Pixel Data replaced by `frames` encapsulated under
 * `transferSyntaxUid`.
 */
function asEncapsulated(
  file: Uint8Array,
  sopUid: string,
  transferSyntaxUid: string,
  frames: Uint8Array[][]
) {
  const dataset = stripFileMeta(file);
  // (7FE0,0010) OB, the last element.
  const pixelData = Buffer.from(dataset).lastIndexOf(
    Buffer.from([0xe0, 0x7f, 0x10, 0x00, 0x4f, 0x42, 0, 0])
  );
  return part10File(
    SOP_CLASS_MR,
    sopUid,
    transferSyntaxUid,
    combine(
      dataset.subarray(0, pixelData),
      elementHeader(0x7fe0, 0x0010, 'OB', 0xffffffff),
      encapsulatedPixelData({ frames })
    )
  );
}

type Kit = { page: Page; volview: VolViewPage; utils: Utils };

// Exercise the local File import path, including metadata scanning and pixel
// decoding, through the same drop event a user produces.
async function dropSlices({ page, volview, utils }: Kit, files: Uint8Array[]) {
  const directory = utils.makeTempDir('import-regressions');
  const paths = files.map((bytes, i) => {
    const file = join(directory, `slice-${i}.dcm`);
    writeFileSync(file, bytes);
    return file;
  });
  await volview.open();
  await expect(page.locator('#app-container')).toBeAttached();
  await utils.dropFiles(paths);
}

/** Hovers the center of `view` and returns the probe's first value cell. */
async function hoverCenter(page: Page, view: Locator) {
  const box = await view.locator('canvas').boundingBox();
  if (!box) throw new Error('The view has no canvas on screen');
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  await page.mouse.move(x, y);
  await page.mouse.move(x + 1, y);
  return page.locator('.probe-value-display .d-flex:first-child .text-right');
}

async function probeCenter(page: Page, view: Locator, expected: number) {
  await expect(await hoverCenter(page, view)).toHaveText(String(expected));
}

/** The voxel value at the center of `view`, once the probe shows a number. */
async function probeValue(page: Page, view: Locator) {
  const value = await hoverCenter(page, view);
  await expect(value).toHaveText(/^-?\d/);
  return value.innerText();
}

async function axialView(page: Page, sliceCount: number) {
  const views = page.locator('[data-testid~="vtk-two-view"]');
  let found = -1;
  await expect
    .poll(
      async () => {
        const labels = await views.locator('.slice-label').allInnerTexts();
        found = labels.findIndex((label) =>
          label.trim().endsWith(`/${sliceCount}`)
        );
        return found;
      },
      { message: `Expected a view showing ${sliceCount} slices` }
    )
    .toBeGreaterThanOrEqual(0);
  return views.nth(found);
}

/** Checks the slices at `indices` of the `count`-slice volume show `value(index)`. */
async function expectSliceValues(
  { page, volview }: Pick<Kit, 'page' | 'volview'>,
  count: number,
  indices: number[],
  value: (index: number) => number
) {
  await volview.waitForViews();
  await volview.waitForLoadingIndicator(
    page.locator('[data-testid~="vtk-two-view"]').first()
  );
  const view = await axialView(page, count);
  for (const index of indices) {
    await selectSlice(page, view, index, count);
    await probeCenter(page, view, value(index));
  }
}

/**
 * Waits for the one volume of `count` slices to load, checks the slices at
 * `indices` show `value(index)`, and expects the one load error it reports.
 */
async function expectPartlyLoaded(
  { page, volview }: Pick<Kit, 'page' | 'volview'>,
  count: number,
  indices: number[],
  value: (index: number) => number
) {
  await volview.waitForVolumeCardSliceCounts([count]);
  await volview.waitForNotification();
  await expectSliceValues({ page, volview }, count, indices, value);
  const name = await page.locator('.volume-card .series-desc').innerText();
  expect(await volview.getNotificationTitles()).toEqual([
    `Error loading ${name}`,
  ]);
}

async function selectSlice(
  page: Page,
  view: Locator,
  index: number,
  count: number
) {
  const slider = view
    .locator('xpath=ancestor::div[contains(@class, "vtk-container-wrapper")]')
    .locator('.slice-slider');
  await waitForTransitions(slider);
  const [box, handle] = await Promise.all([
    slider.boundingBox(),
    slider.locator('.slice-slider-handle').boundingBox(),
  ]);
  if (!box || !handle) throw new Error('The slice slider is off screen');
  const y =
    box.y +
    handle.height / 2 +
    (box.height - handle.height) * (1 - index / (count - 1));
  await page.mouse.click(Math.round(box.x + box.width / 2), Math.round(y));
  await expect(view.locator('.slice-label')).toHaveText(
    `Slice: ${index + 1}/${count}`
  );
}

/** Every slice's center value of the shown `count`-slice volume, in order. */
async function probeEverySlice(
  page: Page,
  volview: VolViewPage,
  count: number
) {
  const view = await axialView(page, count);
  await volview.waitForLoadingIndicator(view);
  const values = [];
  for (let index = 0; index < count; index++) {
    await selectSlice(page, view, index, count);
    values.push(Number(await probeValue(page, view)));
  }
  return values;
}

async function expectOneWarning(
  page: Page,
  volview: VolViewPage,
  title: string,
  detail: string
) {
  expect(await volview.getNotificationTitles()).toEqual([title]);
  await page.locator('.message-center .warn-message').click();
  await expect(page.locator('.message-center .details')).toContainText(detail);
}

test.describe('Local DICOM import regressions', () => {
  test('loads every slice in order with slightly different slice orientations', async ({
    page,
    volview,
    utils,
  }) => {
    const studyUid = newUid();
    const seriesUid = newUid();
    const sopPrefix = newUid();
    const files = Array.from({ length: 121 }, (_, i) =>
      buildSyntheticDicom({
        studyUid,
        seriesUid,
        // The axial representative sorts before the tilted spatial first slice.
        sopUid: `${sopPrefix}.${i === 1 ? '1' : `2.${i}`}`,
        instanceNumber: i + 1,
        imageOrientationPatient:
          i === 0 ? [Math.cos(0.0002), 0, Math.sin(0.0002), 0, 1, 0] : AXIAL,
        imagePositionPatient: [0, 0, i * 5],
        pixelValue: i,
      })
    );

    await dropSlices({ page, volview, utils }, files);
    await volview.waitForVolumeCardSliceCounts([121]);
    await expectSliceValues({ page, volview }, 121, [0, 60, 120], (i) => i);
    expect(await volview.getNotificationsCount()).toBe(0);
  });

  test('applies each file its own rescale slope', async ({
    page,
    volview,
    utils,
  }) => {
    const studyUid = newUid();
    const seriesUid = newUid();
    // The same stored value under two slopes, so the middle slices stand out.
    const slopes = [0.4, 0.4, 1, 1, 0.4, 0.4];
    const files = slopes.map((rescaleSlope, i) =>
      buildSyntheticDicom({
        studyUid,
        seriesUid,
        sopUid: newUid(),
        instanceNumber: i + 1,
        imageOrientationPatient: AXIAL,
        imagePositionPatient: [0, 0, i],
        pixelValue: 2000,
        rescaleSlope,
        rescaleIntercept: -1024,
      })
    );

    await dropSlices({ page, volview, utils }, files);
    await volview.waitForVolumeCardSliceCounts([slopes.length]);
    await expectSliceValues(
      { page, volview },
      slopes.length,
      [0, 2, 3, 5],
      (i) => slopes[i] * 2000 - 1024
    );
    expect(await volview.getNotificationsCount()).toBe(0);
  });

  test('keeps the negative values of a later file whose rescale reaches below the first file', async ({
    page,
    volview,
    utils,
  }) => {
    const studyUid = newUid();
    const seriesUid = newUid();
    // The first file's rescaled values are all unsigned, so a volume typed
    // from it alone would wrap the second file's negative values.
    const intercepts = [0, -3000];
    const files = intercepts.map((rescaleIntercept, i) =>
      buildSyntheticDicom({
        studyUid,
        seriesUid,
        sopUid: newUid(),
        instanceNumber: i + 1,
        imageOrientationPatient: AXIAL,
        imagePositionPatient: [0, 0, i],
        bitsStored: 12,
        pixelValue: 1000,
        rescaleSlope: 1,
        rescaleIntercept,
      })
    );

    await dropSlices({ page, volview, utils }, files);
    await volview.waitForVolumeCardSliceCounts([2]);
    await expectSliceValues(
      { page, volview },
      2,
      [0, 1],
      (i) => 1000 + intercepts[i]
    );
    expect(await volview.getNotificationsCount()).toBe(0);
  });

  test('loads each multi-frame file of a series as its own volume, every frame in order', async ({
    page,
    volview,
    utils,
  }) => {
    const studyUid = newUid();
    const seriesUid = newUid();
    const frames = 3;
    const valuesOf = (file: number) =>
      Array.from(
        { length: frames },
        (_, frame) => (file * frames + frame + 1) * 10
      );
    const files = [0, 1].map((file) =>
      buildSyntheticDicom({
        studyUid,
        seriesUid,
        sopUid: newUid(),
        instanceNumber: file + 1,
        imageOrientationPatient: AXIAL,
        imagePositionPatient: [0, 0, file * frames],
        framePixelValues: valuesOf(file),
      })
    );

    await dropSlices({ page, volview, utils }, files);
    await volview.waitForVolumeCardSliceCounts([frames, frames]);
    await volview.waitForViews();
    const cards = page.locator('.volume-card');
    const shown = [];
    for (const index of [0, 1]) {
      await cards.nth(index).click();
      await expect(cards.nth(index)).toHaveClass(/volume-card-active/);
      shown.push(await probeEverySlice(page, volview, frames));
    }
    expect(shown.sort((a, b) => a[0] - b[0])).toEqual([
      valuesOf(0),
      valuesOf(1),
    ]);
    expect(await volview.getNotificationsCount()).toBe(0);
  });

  test('joins the parts of a concatenation into one volume, every frame in order', async ({
    page,
    volview,
    utils,
  }) => {
    // Two parts of one multi-frame object, frames 0-1 and 2-4 of the whole.
    const parts = [
      { offset: 0, zs: [0, 1] },
      { offset: 2, zs: [2, 3, 4] },
    ];
    const files = parts.map(({ offset, zs }, index) =>
      nativePixelDicom({
        instance: index + 1,
        frames: zs.length,
        words: zs.flatMap((z) => Array(5 * 3).fill((z + 1) * 10)),
        extra: [
          {
            tag: 0x00209161,
            vr: 'UI',
            value: '1.2.826.0.1.3680043.10.997.900',
          },
          { tag: 0x00209162, vr: 'US', value: [index + 1] },
          { tag: 0x00209228, vr: 'UL', value: [offset] },
          {
            tag: 0x52009230,
            vr: 'SQ',
            value: zs.map((z) => [
              {
                tag: 0x00209113,
                vr: 'SQ',
                value: [[{ tag: 0x00200032, vr: 'DS', value: `0\\0\\${z}` }]],
              },
            ]),
          },
        ],
      })
    );

    // The later part first, so file order cannot stand in for frame order.
    await dropSlices({ page, volview, utils }, [...files].reverse());
    await volview.waitForVolumeCardSliceCounts([5]);
    await volview.waitForViews();
    expect(await probeEverySlice(page, volview, 5)).toEqual([
      10, 20, 30, 40, 50,
    ]);
    expect(await volview.getNotificationsCount()).toBe(0);
  });

  test('loads a skewed oblique stack with a warning that its column was squared', async ({
    page,
    volview,
    utils,
  }) => {
    const studyUid = newUid();
    const seriesUid = newUid();
    // The unit cross product of the cosines as printed.
    const normal = [-0.31714, 0.87679, 0.36147];
    const files = [0, 1, 2].map((i) =>
      buildSyntheticDicom({
        studyUid,
        seriesUid,
        sopUid: newUid(),
        instanceNumber: 3 - i,
        imageOrientationPatient: [0.94, 0.34, 0, -0.12, 0.34, -0.93],
        imagePositionPatient: [
          normal[0] * 5 * i,
          normal[1] * 5 * i,
          normal[2] * 5 * i,
        ],
        pixelValue: i,
      })
    );

    await dropSlices({ page, volview, utils }, files);
    await volview.waitForVolumeCardSliceCounts([3]);
    await volview.waitForViews();
    await expectOneWarning(
      page,
      volview,
      'Skewed slice orientation',
      '0.16 degrees off square. The column was squared to the row'
    );
  });

  test('warns that a stack with no slice positions is spaced by its Slice Thickness', async ({
    page,
    volview,
    utils,
  }) => {
    const studyUid = newUid();
    const seriesUid = newUid();
    const files = [1, 2].map((instanceNumber) =>
      buildSyntheticDicom({
        studyUid,
        seriesUid,
        sopUid: newUid(),
        instanceNumber,
        imageOrientationPatient: AXIAL,
        imagePositionPatient: null,
        sliceThickness: 5,
        pixelValue: instanceNumber,
      })
    );

    await dropSlices({ page, volview, utils }, files);
    await volview.waitForVolumeCardSliceCounts([2]);
    await volview.waitForViews();
    await expectOneWarning(
      page,
      volview,
      'Slice spacing assumed',
      'placed 5 mm apart, their Slice Thickness'
    );
  });

  test('loads each image of a series that carries no geometry as its own image', async ({
    page,
    volview,
    utils,
  }) => {
    const studyUid = newUid();
    const seriesUid = newUid();
    // Two radiographs of one series, the same size and placed nowhere, as a
    // PA and a lateral view are.
    const values = [100, 200];
    const files = values.map((pixelValue, i) =>
      buildSyntheticDicom({
        studyUid,
        seriesUid,
        sopUid: newUid(),
        instanceNumber: i + 1,
        imageOrientationPatient: AXIAL,
        imagePositionPatient: null,
        rootGeometry: false,
        modality: 'DX',
        pixelValue,
      })
    );

    await dropSlices({ page, volview, utils }, files);
    await volview.waitForVolumeCardSliceCounts([1, 1]);
    await volview.waitForViews();
    const cards = page.locator('.volume-card');
    const shown = [];
    for (const index of [0, 1]) {
      await cards.nth(index).click();
      await expect(cards.nth(index)).toHaveClass(/volume-card-active/);
      const view = await axialView(page, 1);
      await volview.waitForLoadingIndicator(view);
      shown.push(await probeValue(page, view));
    }
    expect(shown.sort()).toEqual(values.map(String));
    expect(await volview.getNotificationsCount()).toBe(0);
  });

  test('loads an OCT whose frames carry no positions without a warning', async ({
    page,
    volview,
    utils,
  }) => {
    const oct = await GENERATED_CORPUS['oct-slice-thickness-only']();
    await dropSlices({ page, volview, utils }, [oct]);
    await volview.waitForVolumeCardSliceCounts([32]);
    await volview.waitForViewsLoaded();
    expect(await volview.getNotificationsCount()).toBe(0);
  });

  test('loads pixels from a file containing an undefined-length private UN sequence', async ({
    page,
    volview,
    utils,
  }) => {
    const content = toImplicitVr(
      rawElement(0x0043, 0x1030, 'LO', new TextEncoder().encode('VALUE '))
    );
    await dropSlices({ page, volview, utils }, [
      slice({
        pixelValue: 123,
        extraElements: [
          rawElement(0x0043, 0x0010, 'LO', new TextEncoder().encode('TEST')),
          undefinedLengthUnknown(0x0043, 0x1029, sequenceItem(content)),
        ],
      }),
    ]);

    await volview.waitForVolumeCardSliceCounts([1]);
    await volview.waitForViews();
    await volview.waitForLoadingIndicator(
      page.locator('[data-testid~="vtk-two-view"]').first()
    );
    await probeCenter(page, await axialView(page, 1), 123);
    expect(await volview.getNotificationsCount()).toBe(0);
  });

  test('loads the rest of a series and reports once when one slice cannot be decoded', async ({
    page,
    volview,
    utils,
  }) => {
    const studyUid = newUid();
    const seriesUid = newUid();
    const files = Array.from({ length: 5 }, (_, i) =>
      buildSyntheticDicom({
        studyUid,
        seriesUid,
        sopUid: newUid(),
        instanceNumber: i + 1,
        imageOrientationPatient: AXIAL,
        imagePositionPatient: [0, 0, i],
        pixelValue: 10 * (i + 1),
      })
    );
    // 1.2.840.10008.1.2.9 is a transfer syntax no decoder reads.
    const syntax = Buffer.from(files[1]).indexOf('1.2.840.10008.1.2.1\0');
    files[1][syntax + 18] = '9'.charCodeAt(0);

    await dropSlices({ page, volview, utils }, files);
    await expectPartlyLoaded(
      { page, volview },
      5,
      [0, 2, 4],
      (i) => 10 * (i + 1)
    );
    await page.locator('.message-center .error-message').click();
    await expect(page.locator('.message-center .details')).toContainText(
      'File slice-1.dcm cannot be decoded: '
    );
  });

  test('loads the rest of a drop and names each file whose header cannot load', async ({
    page,
    volview,
    utils,
  }) => {
    const studyUid = newUid();
    const seriesUid = newUid();
    const member = (i: number, options: Partial<SyntheticSliceOptions> = {}) =>
      slice({
        studyUid,
        seriesUid,
        instanceNumber: i + 1,
        imagePositionPatient: [0, 0, i],
        ...options,
      });
    await dropSlices({ page, volview, utils }, [
      member(0),
      member(1),
      member(2),
      member(3, { rows: 0 }),
      member(4, { bitsStored: 20, highBit: 15 }),
    ]);

    await volview.waitForVolumeCardSliceCounts([3]);
    expect(await volview.getNotificationTitles()).toEqual([
      'Some files failed to load',
    ]);
    await page.locator('.message-center .error-message').click();
    const details = page.locator('.message-center .details');
    await expect(details).toContainText(
      'slice-3.dcm: Cannot load DICOM file slice-3.dcm: its Rows'
    );
    await expect(details).toContainText(
      'slice-4.dcm: Cannot load DICOM file slice-4.dcm: its pixels cannot be decoded (Bits Stored 20)'
    );
  });

  test('shows a color slice with no red as luminance in its thumbnail', async ({
    page,
    volview,
    utils,
  }) => {
    await dropSlices({ page, volview, utils }, [
      slice({
        sopClassUid: '1.2.840.10008.5.1.4.1.1.7',
        modality: 'OT',
        imagePositionPatient: null,
        rows: 4,
        cols: 4,
        bitsAllocated: 8,
        rgbPixels: Array.from({ length: 4 }, () => [
          0, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 0,
        ]).flat(),
      }),
    ]);
    await volview.waitForVolumeCardSliceCounts([1]);
    const thumbnail = page.locator('.volume-card .thumbnail-container img');
    await expect(thumbnail).toHaveAttribute('src', /^data:image\/png;base64,/);
    const source = await thumbnail.getAttribute('src');
    if (!source) throw new Error('Expected a visible PNG thumbnail');
    const pixels = PNG.sync.read(Buffer.from(source.split(',')[1], 'base64'));
    expect(Array.from(pixels.data.slice(0, 12))).toEqual([
      0, 0, 0, 255, 150, 150, 150, 255, 29, 29, 29, 255,
    ]);
    expect(await volview.getNotificationsCount()).toBe(0);
  });

  test('loads every frame of a multi-frame file of many small frames', async ({
    page,
    volview,
    utils,
  }) => {
    // Below the 2048 slices a WebGL 3D texture holds.
    const count = 2000;
    await dropSlices({ page, volview, utils }, [
      slice({
        rows: 16,
        cols: 16,
        bitsAllocated: 8,
        framePixelValues: Array.from({ length: count }, (_, i) => i % 251),
      }),
    ]);

    await volview.waitForVolumeCardSliceCounts([count]);
    await expectSliceValues(
      { page, volview },
      count,
      [0, count - 1],
      (i) => i % 251
    );
    expect(await volview.getNotificationsCount()).toBe(0);
  });

  test('loads the frames a multi-frame file cut short holds and reports the rest', async ({
    page,
    volview,
    utils,
  }) => {
    const count = 40;
    const frameBytes = 128 * 128;
    const file = slice({
      rows: 128,
      cols: 128,
      bitsAllocated: 8,
      framePixelValues: Array.from({ length: count }, (_, i) => i + 1),
    });
    // Ends halfway through frame 38, so frames 38 and 39 are missing.
    await dropSlices({ page, volview, utils }, [
      file.subarray(0, file.length - frameBytes * 1.5),
    ]);

    await expectPartlyLoaded({ page, volview }, count, [0, 37], (i) => i + 1);
  });

  test('loads the frames a multi-frame file whose Pixel Data element is too short holds', async ({
    page,
    volview,
    utils,
  }) => {
    const file = slice({ framePixelValues: [10, 20] });
    // Number of Frames says 3 over Pixel Data that holds 2.
    const frames = Buffer.from(file).indexOf('IS\x02\x002 ', 0, 'latin1');
    file[frames + 4] = '3'.charCodeAt(0);

    await dropSlices({ page, volview, utils }, [file]);

    await expectPartlyLoaded({ page, volview }, 3, [0, 1], (i) => 10 * (i + 1));
  });

  test('loads the frames an RLE multi-frame file cut short holds and reports the rest', async ({
    page,
    volview,
    utils,
  }) => {
    const count = 10;
    const sopUid = newUid();
    const native = slice({
      sopUid,
      rows: 128,
      cols: 128,
      bitsAllocated: 8,
      framePixelValues: Array.from({ length: count }, (_, i) => i + 1),
    });
    const frames = Array.from({ length: count }, (_, i) => [
      uniformRleFrame(i + 1, 128 * 128),
    ]);
    const file = asEncapsulated(native, sopUid, RLE_LOSSLESS, frames);
    // Ends halfway through frame 9's item, so frames 9 and 10 are missing.
    const item = 8 + frames[0][0].length;
    await dropSlices({ page, volview, utils }, [
      file.subarray(0, file.length - 8 - item * 1.5),
    ]);

    await expectPartlyLoaded({ page, volview }, count, [0, 7], (i) => i + 1);
  });
});
