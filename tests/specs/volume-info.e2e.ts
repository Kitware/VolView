import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures';
import {
  setValueVueInput,
  type VolViewPage,
} from '../pageobjects/volview.page';
import type { Scratch } from '../scratch';
import type { Utils } from './utils';
import {
  buildSyntheticDicom,
  newUid,
  rawElement,
  type SyntheticSliceOptions,
} from './syntheticDicom';

type Kit = { volview: VolViewPage; utils: Utils; scratch: Scratch };

function slice(options: Partial<SyntheticSliceOptions> = {}) {
  return buildSyntheticDicom({
    studyUid: newUid(),
    seriesUid: newUid(),
    sopUid: newUid(),
    instanceNumber: 1,
    imageOrientationPatient: [1, 0, 0, 0, 1, 0],
    imagePositionPatient: [0, 0, 0],
    pixelSpacing: [0.5, 0.25],
    pixelValue: 80,
    ...options,
  });
}

async function openFile(
  { volview, utils, scratch }: Kit,
  name: string,
  bytes: Uint8Array,
  slices = 1
) {
  scratch.writeFile(name, bytes);
  await volview.open(`?urls=[tmp/${name}]`);
  await volview.waitForVolumeCardSliceCounts([slices]);
  await utils.openVolumeInfo();
}

const openFromView = (page: Page) =>
  page.locator('[data-testid="view-info-button"]').first().click();

test.describe('Volume Info dialog', () => {
  test('updates derived spacing after another slice arrives and restores it with the session', async ({
    volview,
    utils,
    scratch,
  }) => {
    const step = utils.volumeInfoStep;
    const studyUid = newUid();
    const seriesUid = newUid();
    const second = scratch.writeFile(
      'spacing-second.dcm',
      slice({
        studyUid,
        seriesUid,
        instanceNumber: 2,
        imagePositionPatient: [0, 0, 2],
      })
    );
    await openFile(
      { volview, utils, scratch },
      'spacing-first.dcm',
      slice({ studyUid, seriesUid })
    );
    await expect(step('X')).toHaveText('0.25');
    await expect(
      utils.volumeInfo.locator('[data-testid="spacing-axis-Z"]')
    ).toContainText('One sample');
    await utils.closeVolumeInfo();

    await utils.dropFiles([second]);
    await volview.waitForVolumeCardSliceCounts([2]);
    await utils.openVolumeInfo();
    await expect(step('Z')).toHaveText('2');
    await utils.closeVolumeInfo();

    const saved = await volview.saveSession();
    await volview.open(`?urls=[tmp/${saved}]`);
    await volview.waitForVolumeCardSliceCounts([2]);
    await utils.openVolumeInfo();
    await expect(step('X')).toHaveText('0.25');
    await expect(step('Z')).toHaveText('2');
  });

  test('preserves the valid axis when the other PixelSpacing value is unusable', async ({
    volview,
    utils,
    scratch,
  }) => {
    await openFile(
      { volview, utils, scratch },
      'spacing-partial.dcm',
      slice({ pixelSpacing: [0, 0.25] })
    );
    await expect(utils.volumeInfoStep('X')).toHaveText('0.25');
  });

  test('reports the declared step of a single-file multiframe volume', async ({
    volview,
    utils,
    scratch,
  }) => {
    await openFile(
      { volview, utils, scratch },
      'spacing-multiframe.dcm',
      slice({ framePixelValues: [40, 80], spacingBetweenSlices: 1.5 }),
      2
    );
    await expect(utils.volumeInfoStep('Z')).toHaveText('1.5');
  });

  test('converts ultrasound region spacing from cm to mm', async ({
    volview,
    utils,
    scratch,
  }) => {
    await openFile(
      { volview, utils, scratch },
      'spacing-ultrasound.dcm',
      slice({
        modality: 'US',
        sopClassUid: '1.2.840.10008.5.1.4.1.1.6.1',
        ultrasoundRegion: { physicalDeltaX: 0.05, physicalDeltaY: 0.03 },
      })
    );
    await expect(utils.volumeInfoStep('X')).toHaveText('0.5');
    await expect(utils.volumeInfoStep('Y')).toHaveText('0.3');
  });

  test('describes a non-DICOM image without DICOM sections', async ({
    page,
    utils,
    scratch,
  }) => {
    const { volumeInfo: dialog, volumeInfoStep: step } = utils;
    const header = [
      'NRRD0005',
      'type: unsigned char',
      'dimension: 3',
      'sizes: 4 3 2',
      'space: left-posterior-superior',
      'space directions: (0,0.5,0) (-0.25,0,0) (0,0,2)',
      'space origin: (10,20,30)',
      'encoding: ascii',
    ].join('\n');
    const values = Array.from({ length: 24 }, (_, index) => index).join(' ');
    scratch.writeFile('volume-info-grid.nrrd', `${header}\n\n${values}`);
    await utils.openVolViewPage('volume-info-grid.nrrd');
    await utils.openVolumeInfo();
    await expect(dialog).toContainText('volume-info-grid.nrrd');
    await expect(
      dialog.locator('[data-testid="volume-info-Dimensions"]')
    ).toContainText('4, 3, 2');
    await expect(
      dialog.locator('[data-testid="volume-info-Origin"]')
    ).toContainText('10, 20, 30');
    await expect(
      dialog.locator('[data-testid="volume-info-X direction"]')
    ).toContainText('0, 1, 0');
    await expect(step('X')).toHaveText('0.5');
    await expect(step('Y')).toHaveText('0.25');
    await expect(step('Z')).toHaveText('2');
    await expect(dialog).not.toContainText('Patient and study');
    await expect(
      dialog.locator('[data-testid="volume-info-tags"]')
    ).toHaveCount(0);
    await utils.closeVolumeInfo();

    await openFromView(page);
    await expect(dialog).toContainText('volume-info-grid.nrrd');
  });

  test('lists study details and the first instance tags, and opens from the view', async ({
    page,
    volview,
    utils,
    scratch,
  }) => {
    const dialog = utils.volumeInfo;
    await openFile(
      { volview, utils, scratch },
      'volume-info-tags.dcm',
      slice({
        patientId: 'INFO-PATIENT-7',
        seriesNumber: 42,
        extraElements: [
          rawElement(
            0x0040,
            0x0280,
            'ST',
            new TextEncoder().encode('A'.repeat(300))
          ),
        ],
      })
    );
    await expect(dialog).toContainText('INFO-PATIENT-7');
    await expect(dialog).toContainText('Series number');
    // Double-click the text itself, which sits at the start of a wide cell.
    const seriesNumber = dialog.locator(
      '[data-testid="volume-info-Series number"] td:nth-child(2)'
    );
    const box = await seriesNumber.boundingBox();
    if (!box) throw new Error('The series number cell is off screen');
    await seriesNumber.dblclick({
      position: { x: 18, y: Math.round(box.height / 2) },
    });
    await expect
      .poll(() => page.evaluate(() => window.getSelection()?.toString().trim()))
      .toBe('42');

    const tags = dialog.locator('[data-testid="volume-info-tags"]');
    await tags.locator('button').click();
    const filter = tags.locator('input');
    await expect(tags.locator('thead')).toHaveText(/Tag\s+Name\s+VR\s+Value/, {
      useInnerText: true,
    });
    await setValueVueInput(filter, 'SeriesNumber');
    const rows = tags.locator('[data-testid="volume-info-tag"]');
    await expect(rows).toHaveCount(1);
    await expect(rows).toHaveText(/\(0020,0011\)\s+SeriesNumber\s+IS\s+42/, {
      useInnerText: true,
    });
    await tags.locator('.v-field__clearable .v-icon').click();
    await expect
      .poll(() => rows.count(), {
        message: 'Expected the cleared filter to list every tag',
      })
      .toBeGreaterThanOrEqual(10);
    await setValueVueInput(filter, 'CommentsOnThePerformedProcedureStep');
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText(`${'A'.repeat(256)}… (300 characters)`);
    await expect(dialog).toContainText('Transfer syntax: 1.2.840.10008.1.2.1.');
    await utils.closeVolumeInfo();

    await volview.waitForViews();
    await openFromView(page);
    await expect(dialog).toContainText('INFO-PATIENT-7');
  });
});
