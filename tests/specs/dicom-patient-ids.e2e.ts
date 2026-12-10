import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures';
import { startDicomWebServer } from '../server/dicomweb-server';
import { newUid } from './syntheticDicom';
import type { createUtils } from './utils';

const DIRECTORY = 'dicom-patient-ids';
const MANIFEST = 'dicom-patient-ids.json';

/**
 * Writes one single-slice series per Patient ID, all in one study, and opens
 * them. Each ID is of even length, so the tag reader keeps it without a
 * padding space.
 */
async function openSeries(
  utils: ReturnType<typeof createUtils>,
  patientIds: string[]
) {
  const studyUid = newUid();
  await utils.openManifest(
    utils.writeDicomFiles(
      DIRECTORY,
      patientIds.map((patientId, index) => ({
        name: `series-${index}.dcm`,
        patientId,
        studyUid,
        seriesUid: newUid(),
        sopUid: newUid(),
        instanceNumber: 1,
        imageOrientationPatient: [1, 0, 0, 0, 1, 0],
        imagePositionPatient: [0, 0, 0],
      }))
    ),
    MANIFEST
  );
}

async function removeSelectedStudy(page: Page) {
  await page.locator('.study-selector input').check();
  await page
    .locator('#patient-data-studies')
    .locator('xpath=preceding-sibling::*[1]')
    .locator('button')
    .click();
}

test.describe('DICOM Patient IDs', () => {
  test('removes the series of a patient whose ID names an object member', async ({
    page,
    utils,
  }) => {
    await openSeries(utils, ['toString']);

    const cards = page.locator('.volume-card');
    await expect(
      cards,
      'expected one volume card for the loaded series'
    ).toHaveCount(1);
    await removeSelectedStudy(page);
    await expect(cards).toHaveCount(0);
  });

  test('opens the panel of a patient whose ID names a built-in section', async ({
    page,
    utils,
  }) => {
    await openSeries(utils, ['sampleData']);

    await expect(
      page.locator('.volume-card'),
      'expected the patient panel to open on its loaded series'
    ).toHaveCount(1);
  });

  test('lists a study whose series carry different Patient IDs under one patient', async ({
    page,
    utils,
  }) => {
    await openSeries(utils, ['PATIENT1', 'PATIENT2']);

    const cards = page.locator('.volume-card');
    const patients = page.locator('.patient-header-name');
    await expect(cards).toHaveCount(2);
    await expect(patients).toHaveCount(1);

    await removeSelectedStudy(page);
    await expect(cards).toHaveCount(0);
    await expect(patients).toHaveCount(0);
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
