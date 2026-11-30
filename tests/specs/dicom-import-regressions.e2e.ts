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
  newUid,
  rawElement,
  sequenceItem,
  toImplicitVr,
  undefinedLengthUnknown,
} from './syntheticDicom';

const AXIAL = [1, 0, 0, 0, 1, 0] as const;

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

async function probeCenter(page: Page, view: Locator, expected: number) {
  const box = await view.locator('canvas').boundingBox();
  if (!box) throw new Error('The view has no canvas on screen');
  const x = Math.round(box.x + box.width / 2);
  const y = Math.round(box.y + box.height / 2);
  await page.mouse.move(x, y);
  await page.mouse.move(x + 1, y);
  await expect(
    page.locator('.probe-value-display .d-flex:first-child .text-right')
  ).toHaveText(String(expected));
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
  test('keeps the planned 5 mm spacing with slightly different slice orientations', async ({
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
    await volview.waitForViews();
    await volview.waitForLoadingIndicator(
      page.locator('[data-testid~="vtk-two-view"]').first()
    );
    await utils.openVolumeInfo();
    await expect(utils.volumeInfoStep('Z')).toHaveText('5');
    await utils.closeVolumeInfo();
    const view = await axialView(page, 121);
    for (const index of [0, 60, 120]) {
      await selectSlice(page, view, index, 121);
      await probeCenter(page, view, index);
    }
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
      buildSyntheticDicom({
        studyUid: newUid(),
        seriesUid: newUid(),
        sopUid: newUid(),
        instanceNumber: 1,
        imageOrientationPatient: AXIAL,
        imagePositionPatient: [0, 0, 0],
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
    await volview.waitForVolumeCardSliceCounts([5]);
    await volview.waitForNotification();
    await volview.waitForViews();
    await volview.waitForLoadingIndicator(
      page.locator('[data-testid~="vtk-two-view"]').first()
    );
    const view = await axialView(page, 5);
    for (const index of [0, 2, 4]) {
      await selectSlice(page, view, index, 5);
      await probeCenter(page, view, 10 * (index + 1));
    }
    const name = await page.locator('.volume-card .series-desc').innerText();
    expect(await volview.getNotificationTitles()).toEqual([
      `Error loading ${name}`,
    ]);
  });

  test('loads the rest of a drop and names each file whose header cannot load', async ({
    page,
    volview,
    utils,
  }) => {
    const studyUid = newUid();
    const seriesUid = newUid();
    const slice = (
      i: number,
      options: Partial<Parameters<typeof buildSyntheticDicom>[0]> = {}
    ) =>
      buildSyntheticDicom({
        studyUid,
        seriesUid,
        sopUid: newUid(),
        instanceNumber: i + 1,
        imageOrientationPatient: AXIAL,
        imagePositionPatient: [0, 0, i],
        ...options,
      });
    const twoFrames = slice(5, { framePixelValues: [1, 2] });
    // Number of Frames says 3 over Pixel Data that holds 2.
    const frames = Buffer.from(twoFrames).indexOf('IS\x02\x002 ', 0, 'latin1');
    twoFrames[frames + 4] = '3'.charCodeAt(0);

    await dropSlices({ page, volview, utils }, [
      slice(0),
      slice(1),
      slice(2),
      slice(3, { rows: 0 }),
      slice(4, { bitsStored: 20, highBit: 15 }),
      twoFrames,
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
    await expect(details).toContainText(
      'slice-5.dcm: Cannot load DICOM file slice-5.dcm: it declares more frames'
    );
  });

  test('shows a color slice with no red as luminance in its thumbnail', async ({
    page,
    volview,
    utils,
  }) => {
    await dropSlices({ page, volview, utils }, [
      buildSyntheticDicom({
        studyUid: newUid(),
        seriesUid: newUid(),
        sopUid: newUid(),
        sopClassUid: '1.2.840.10008.5.1.4.1.1.7',
        modality: 'OT',
        instanceNumber: 1,
        imageOrientationPatient: AXIAL,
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
      0, 0, 0, 255, 255, 255, 255, 255, 50, 50, 50, 255,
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
      buildSyntheticDicom({
        studyUid: newUid(),
        seriesUid: newUid(),
        sopUid: newUid(),
        instanceNumber: 1,
        imageOrientationPatient: AXIAL,
        imagePositionPatient: [0, 0, 0],
        rows: 16,
        cols: 16,
        bitsAllocated: 8,
        framePixelValues: Array.from({ length: count }, (_, i) => i % 251),
      }),
    ]);

    await volview.waitForVolumeCardSliceCounts([count]);
    await volview.waitForViews();
    await volview.waitForLoadingIndicator(
      page.locator('[data-testid~="vtk-two-view"]').first()
    );
    const view = await axialView(page, count);
    for (const index of [0, count - 1]) {
      await selectSlice(page, view, index, count);
      await probeCenter(page, view, index % 251);
    }
    expect(await volview.getNotificationsCount()).toBe(0);
  });

  test('loads the frames a multi-frame file cut short holds and reports the rest', async ({
    page,
    volview,
    utils,
  }) => {
    const count = 40;
    const frameBytes = 128 * 128;
    const file = buildSyntheticDicom({
      studyUid: newUid(),
      seriesUid: newUid(),
      sopUid: newUid(),
      instanceNumber: 1,
      imageOrientationPatient: AXIAL,
      imagePositionPatient: [0, 0, 0],
      rows: 128,
      cols: 128,
      bitsAllocated: 8,
      framePixelValues: Array.from({ length: count }, (_, i) => i + 1),
    });
    // Ends halfway through frame 38, so frames 38 and 39 are missing.
    await dropSlices({ page, volview, utils }, [
      file.subarray(0, file.length - frameBytes * 1.5),
    ]);

    await volview.waitForVolumeCardSliceCounts([count]);
    await volview.waitForNotification();
    await volview.waitForViews();
    await volview.waitForLoadingIndicator(
      page.locator('[data-testid~="vtk-two-view"]').first()
    );
    const view = await axialView(page, count);
    for (const index of [0, 37]) {
      await selectSlice(page, view, index, count);
      await probeCenter(page, view, index + 1);
    }
    const name = await page.locator('.volume-card .series-desc').innerText();
    expect(await volview.getNotificationTitles()).toEqual([
      `Error loading ${name}`,
    ]);
  });
});
