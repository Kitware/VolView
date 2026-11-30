import * as fs from 'node:fs';
import * as path from 'node:path';
import JSZip from 'jszip';
import { PNG } from 'pngjs';
import { expect, type Locator, type Page } from '@playwright/test';
import { TEMP_DIR } from '../e2eRun';
import {
  containsText,
  createVolViewPage,
  exactText,
  waitForTransitions,
} from '../pageobjects/volview.page';
import type { Scratch } from '../scratch';
import type { TestDataset } from '../datasets';
import {
  buildSyntheticDicom,
  newUid,
  type SyntheticSliceOptions,
} from './syntheticDicom';

const ACQUISITION_SLICE_SPACING = 2.5;

type AcquisitionPass = {
  number: number;
  firstSliceZ: number;
  sliceCount: number;
};

export const createUtils = (page: Page, scratch: Scratch) => {
  const volview = createVolViewPage(page, scratch);

  const captureViewPixels = async (
    selector: string,
    inset: number,
    fileName: string
  ) => {
    const screenshot = PNG.sync.read(
      await page.screenshot({ path: path.join(TEMP_DIR, fileName) })
    );
    const geometry = await page.evaluate(
      (viewSelector) => ({
        width: window.innerWidth,
        height: window.innerHeight,
        views: Array.from(document.querySelectorAll(viewSelector)).map(
          (view) => {
            const rect = view.getBoundingClientRect();
            return {
              x: rect.x,
              y: rect.y,
              width: rect.width,
              height: rect.height,
            };
          }
        ),
      }),
      selector
    );
    const scaleX = screenshot.width / geometry.width;
    const scaleY = screenshot.height / geometry.height;
    return geometry.views.map((rect) => {
      const x = Math.trunc((rect.x + inset) * scaleX);
      const y = Math.trunc((rect.y + inset) * scaleY);
      const width = Math.trunc((rect.width - 2 * inset) * scaleX);
      const height = Math.trunc((rect.height - 2 * inset) * scaleY);
      if (
        width <= 0 ||
        height <= 0 ||
        x < 0 ||
        y < 0 ||
        x + width > screenshot.width ||
        y + height > screenshot.height
      )
        throw new Error(
          `Expected a nonempty view crop inside the screenshot: ${selector}`
        );
      const data = Buffer.alloc(width * height * 4);
      for (let row = 0; row < height; row++) {
        const source = ((y + row) * screenshot.width + x) * 4;
        screenshot.data.copy(data, row * width * 4, source, source + width * 4);
      }
      return { width, height, data };
    });
  };

  const capture2DViewPixels = async (inset: number, fileName: string) => {
    const views = await captureViewPixels(
      '[data-testid~="vtk-two-view"]',
      inset,
      fileName
    );
    return views.map(({ width, data }) => ({
      width,
      data: Array.from(data),
    }));
  };

  const capture2DViewScreenshotMetrics = async (fileName: string) => {
    const views = await captureViewPixels(
      '[data-testid~="vtk-two-view"]',
      40,
      fileName
    );
    return views.map(({ data }) => {
      let colored = 0;
      let blue = 0;
      let checksum = 0;
      for (let i = 0; i < data.length; i += 4) {
        const red = data[i];
        const green = data[i + 1];
        const blueChannel = data[i + 2];
        if (
          Math.max(red, green, blueChannel) -
            Math.min(red, green, blueChannel) >
          40
        )
          colored++;
        if (blueChannel > red + 40 && blueChannel > green + 40) blue++;
        checksum += red + 3 * green + 7 * blueChannel;
      }
      return { colored, blue, checksum };
    });
  };

  const waitForModuleTransitions = () =>
    waitForTransitions(
      page.locator('#module-container'),
      'Expected the module panels to finish moving'
    );

  /** Moves the pointer onto the center of `locator` without clicking. */
  const moveToElement = async (locator: Locator) => {
    await locator.scrollIntoViewIfNeeded();
    const box = await locator.boundingBox();
    if (!box) throw new Error('Expected the element to be on screen');
    await page.mouse.move(
      Math.round(box.x + box.width / 2),
      Math.round(box.y + box.height / 2)
    );
  };

  /**
   * Parks the pointer on the header and waits for closing tooltips to fade.
   * Open tooltips are left alone: one held by keyboard focus never closes.
   */
  const moveToHeader = async () => {
    await moveToElement(page.locator('header'));
    await expect(
      page.locator(
        '.v-tooltip:not(.v-overlay--active) .v-overlay__content:visible'
      )
    ).toHaveCount(0);
  };

  const selectLayout = async (
    name: string,
    count2D: number,
    has3D: boolean
  ) => {
    await volview.layoutButton.click();
    const option = page.locator('.v-list-item-title', {
      hasText: exactText(name),
    });
    await option.click();
    await expect(option).toBeHidden();
    await volview.waitForViewCounts(count2D, has3D);
  };

  const waitForOpenMenu = () =>
    waitForTransitions(
      page.locator('.v-menu.v-overlay--active .v-overlay__content').first()
    );

  const showObliqueLayout = async () => {
    await volview.layoutButton.click();
    await waitForOpenMenu();
    await page
      .locator('.v-list-item-title', { hasText: exactText('Oblique') })
      .click();
    await expect(page.locator('.oblique-grid')).toBeVisible();
  };

  /** Shows the image of `card` in every view through its dataset menu. */
  const showInAllViews = async (card: Locator) => {
    await card.locator('[data-testid="dataset-menu-button"]').click();
    await waitForOpenMenu();
    await page
      .locator('.v-list-item', { hasText: containsText('Show in all views') })
      .first()
      .click();
    await page.keyboard.press('Escape');
  };

  /** Picks the layout grid cell at `index`, which shows `count` views. */
  const selectGrid = async (index: number, count: number) => {
    await volview.layoutButton.click();
    const cell = page.locator(
      `.v-menu .grid-cell:nth-child(${index + 1}) .grid-cell-box`
    );
    await cell.hover();
    await cell.click();
    await expect(cell).toBeHidden();
    await expect(page.locator('.grid-item')).toHaveCount(count);
  };

  const writeMetaImage = (
    fileName: string,
    { spacing = '1 1 1', size = 16, step = 1 } = {}
  ) => {
    const header = [
      'ObjectType = Image',
      'NDims = 3',
      `DimSize = ${size} ${size} ${size}`,
      `ElementSpacing = ${spacing}`,
      'ElementType = MET_UCHAR',
      'ElementDataFile = LOCAL',
      '',
    ].join('\n');
    const voxels = Uint8Array.from(
      { length: size ** 3 },
      (_, i) => (i * step) % 256
    );
    scratch.writeFile(fileName, Buffer.concat([Buffer.from(header), voxels]));
    return fileName;
  };

  /** A directory under TEMP_DIR for one spec's generated files. */
  const makeTempDir = (dirName: string) => scratch.makeDir(dirName);

  const writeManifestToFile = async (manifest: unknown, fileName: string) =>
    scratch.writeFile(fileName, JSON.stringify(manifest));

  const writeManifestToZip = async (
    manifest: unknown | string,
    fileName: string
  ) => {
    const manifestString =
      typeof manifest === 'string'
        ? fs.readFileSync(manifest)
        : JSON.stringify(manifest, null, 2);
    const zip = new JSZip();
    zip.file('manifest.json', manifestString);
    return scratch.writeFile(
      fileName,
      await zip.generateAsync({ type: 'nodebuffer' })
    );
  };

  /** Writes a manifest of `resources` under TEMP_DIR and opens it. */
  const openManifest = async (
    resources: readonly unknown[],
    manifestName: string
  ) => {
    await writeManifestToFile({ resources }, manifestName);
    await volview.open(`?urls=[tmp/${manifestName}]`);
  };

  /** Opens a generated file under TEMP_DIR through a one-entry manifest. */
  const openFileThroughManifest = (fileName: string, manifestName: string) =>
    openManifest([{ url: `/tmp/${fileName}`, name: fileName }], manifestName);

  const openVolViewPage = async (fileName: string) => {
    await volview.open(`?urls=[tmp/${fileName}]`);
    await volview.waitForViews();
    expect(await volview.getNotificationsCount()).toEqual(0);
  };

  const readSavedSessionWithoutSelection = async (sessionFileName: string) => {
    const zip = await JSZip.loadAsync(
      fs.readFileSync(path.join(TEMP_DIR, sessionFileName))
    );
    const manifest = JSON.parse(
      await zip.file('manifest.json')!.async('string')
    );
    manifest.imageSegments.forEach((entry: { selectedSegmentId?: string }) => {
      delete entry.selectedSegmentId;
    });
    zip.file('manifest.json', JSON.stringify(manifest));
    return { zip, manifest };
  };

  const openUrls = async (datasets: ReadonlyArray<TestDataset>) => {
    const manifest = {
      resources: datasets.map(({ name }) => ({ url: `/tmp/${name}` })),
    };
    const fileName = `openUrlsManifest_${Date.now()}_${Math.random()
      .toString(36)
      .substring(7)}.json`;
    await writeManifestToFile(manifest, fileName);
    await openVolViewPage(fileName);
  };

  const openTwoImagesInFourUp = async (
    datasets: readonly [TestDataset, TestDataset]
  ) => {
    await openUrls(datasets);
    await volview.waitForViews();
    await expect
      .poll(() => page.locator('.volume-card').count(), {
        message: 'Expected both volume cards to appear',
      })
      .toBeGreaterThanOrEqual(2);
    await expect(
      page.locator('.grid-item'),
      'Expected the Four Up layout (4 slots)'
    ).toHaveCount(4);
  };

  /** The item labelled `label` in the open Vuetify menu or select list. */
  const overlayOption = (label: string) =>
    page.locator('div.v-overlay--active div.v-list-item', {
      hasText: exactText(label),
    });

  /** Route a sample's compiled URL to the locally cached fixture. */
  const useCachedSample = (dataset: { origin: string; name: string }) =>
    page.addInitScript(
      ({ remote, local }) => {
        const original = window.fetch;
        window.fetch = (input, init) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url !== remote) return original(input, init);
          const target =
            input instanceof Request
              ? new Request(new URL(local, location.href), input)
              : local;
          return original(target, init);
        };
      },
      { remote: dataset.origin, local: `/tmp/${dataset.name}` }
    );

  /** Loads a file into the page already open, through the Open files dialog. */
  const openThroughDialog = async (
    filePath: string,
    beforeSelection?: () => Promise<unknown>
  ) => {
    const [chooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.locator('[data-testid="control-button-Open files"]').click(),
    ]);
    await beforeSelection?.();
    await chooser.setFiles(filePath);
  };

  /** Drops local files onto the open app using its files-list import path. */
  const dropFiles = async (filePaths: string[]) => {
    const files = filePaths.map((filePath) => ({
      name: path.basename(filePath),
      base64: fs.readFileSync(filePath).toString('base64'),
    }));
    const dropped = await page.evaluate((encoded) => {
      const transfer = new DataTransfer();
      encoded.forEach(({ name, base64 }) => {
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1)
          bytes[i] = binary.charCodeAt(i);
        transfer.items.add(new File([bytes], name));
      });

      const target = document.querySelector('#app-container');
      if (!target) return false;

      const drop = new Event('drop', { bubbles: true, cancelable: true });
      // Synthetic items have no filesystem entry, so use the files list.
      Object.defineProperty(drop, 'dataTransfer', {
        value: { items: null, files: transfer.files },
      });
      // dispatchEvent reports preventDefault, not delivery.
      target.dispatchEvent(drop);
      return true;
    }, files);
    expect(dropped).toBe(true);
  };

  /**
   * Writes synthetic DICOM files into a directory under TEMP_DIR and returns
   * their manifest resources.
   */
  const writeDicomFiles = (
    dirName: string,
    files: (SyntheticSliceOptions & { name: string })[]
  ) => {
    const dir = makeTempDir(dirName);
    return files.map(({ name, ...options }) => {
      fs.writeFileSync(path.join(dir, name), buildSyntheticDicom(options));
      return { url: `tmp/${dirName}/${name}`, name };
    });
  };

  /**
   * Writes acquisitions of one series as axial 2.5 mm stacks and returns their
   * manifest resources. Instance numbers are unique across passes, so no
   * instance looks like a re-send.
   */
  const writeAcquisitions = (
    dirName: string,
    uids: { studyUid: string; seriesUid: string },
    passes: AcquisitionPass[]
  ) =>
    writeDicomFiles(
      dirName,
      passes.flatMap(({ number, firstSliceZ, sliceCount }) =>
        Array.from({ length: sliceCount }, (_, i) => ({
          name: `acq${number}-slice${i}.dcm`,
          ...uids,
          sopUid: newUid(),
          instanceNumber: number * 100 + i,
          acquisitionNumber: number,
          imageOrientationPatient: [1, 0, 0, 0, 1, 0],
          imagePositionPatient: [
            0,
            0,
            firstSliceZ + i * ACQUISITION_SLICE_SPACING,
          ],
          sliceThickness: ACQUISITION_SLICE_SPACING,
        }))
      )
    );

  const volumeInfo = page.locator('[data-testid="volume-info"]');

  /** Opens the Info dialog from the first data card's menu. */
  const openVolumeInfo = async () => {
    const menu = await volview.openMenu(volview.datasetMenuButtons.first());
    await menu.locator('[data-testid="dataset-menu-info-item"]').click();
    await expect(volumeInfo).toBeVisible();
    await waitForTransitions(volumeInfo);
  };

  // The fading scrim takes clicks until the whole overlay unmounts.
  const closeVolumeInfo = () =>
    volview.closeDialog(
      page.locator('.v-dialog.v-overlay--active', { has: volumeInfo })
    );

  /** The Info dialog's spacing step along `axis`. */
  const volumeInfoStep = (axis: 'X' | 'Y' | 'Z') =>
    volumeInfo.locator(`[data-testid="spacing-axis-${axis}"] td:nth-child(2)`);

  return {
    dropFiles,
    writeDicomFiles,
    writeAcquisitions,
    volumeInfo,
    openVolumeInfo,
    closeVolumeInfo,
    volumeInfoStep,
    captureViewPixels,
    capture2DViewPixels,
    capture2DViewScreenshotMetrics,
    waitForModuleTransitions,
    moveToElement,
    moveToHeader,
    selectLayout,
    showObliqueLayout,
    showInAllViews,
    selectGrid,
    writeMetaImage,
    makeTempDir,
    writeManifestToFile,
    openManifest,
    openFileThroughManifest,
    writeManifestToZip,
    openVolViewPage,
    readSavedSessionWithoutSelection,
    openUrls,
    openTwoImagesInFourUp,
    overlayOption,
    useCachedSample,
    openThroughDialog,
  };
};

export type Utils = ReturnType<typeof createUtils>;
