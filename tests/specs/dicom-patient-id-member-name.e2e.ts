import { test, expect } from '../fixtures';
import { startDicomWebServer } from '../server/dicomweb-server';
import { buildSyntheticDicom, newUid } from './syntheticDicom';

const FILE_NAME = 'dicom-patient-id-member-name.dcm';
const MANIFEST = 'dicom-patient-id-member-name.json';
const SERIES_UID = newUid();

test.describe('DICOM Patient ID that names an object member', () => {
  test.beforeEach(async ({ scratch, utils }) => {
    scratch.writeFile(
      FILE_NAME,
      buildSyntheticDicom({
        // Even length, so the tag reader keeps it without a padding space.
        patientId: 'toString',
        studyUid: newUid(),
        seriesUid: SERIES_UID,
        sopUid: newUid(),
        instanceNumber: 1,
        imageOrientationPatient: [1, 0, 0, 0, 1, 0],
        imagePositionPatient: [0, 0, 0],
      })
    );
    await utils.openFileThroughManifest(FILE_NAME, MANIFEST);
  });

  test('lists the series in the data browser', async ({ page }) => {
    await expect(
      page.locator('.volume-card .series-desc'),
      'expected one volume card for the loaded series'
    ).toHaveText([SERIES_UID]);
  });

  test('removes the series with its selected study', async ({ page }) => {
    const cards = page.locator('.volume-card');
    await expect(cards).toHaveCount(1);
    await page.locator('.study-selector input').check();
    await page
      .locator('#patient-data-studies')
      .locator('xpath=preceding-sibling::*[1]')
      .locator('button')
      .click();
    await expect(cards).toHaveCount(0);
  });
});

const tag = (vr: string, value: unknown) => ({ vr, Value: [value] });

// A QIDO-RS study search result in the DICOM JSON model.
const studyRecord = (patientId: string) => ({
  '00100010': tag('PN', { Alphabetic: `Patient^${patientId}` }),
  '00100020': tag('LO', patientId),
  '0020000D': tag('UI', newUid()),
});

test.describe('DICOMweb Patient ID that names an object member', () => {
  let server: Awaited<ReturnType<typeof startDicomWebServer>>;

  test.beforeEach(async () => {
    server = await startDicomWebServer();
  });

  test.afterEach(async () => {
    await server.stop();
  });

  test('lists every patient the study search returns', async ({
    page,
    volview,
  }) => {
    server.replies.studySearch = {
      status: 200,
      json: [studyRecord('toString'), studyRecord('plain')],
    };
    await volview.open(`?dicomweb=${server.root}`);

    await expect(page.locator('.patient-header-name')).toHaveCount(2);
    await expect(page.locator('#data-module p.error-message')).toHaveCount(0);
  });
});
