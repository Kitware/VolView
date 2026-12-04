import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '../fixtures';
import { buildSyntheticDicom, newUid } from './syntheticDicom';

const DIRECTORY = 'dicom-study-patient-ids';
const MANIFEST = 'dicom-study-patient-ids.json';

test('lists a study whose series carry different Patient IDs under one patient', async ({
  page,
  volview,
  utils,
}) => {
  const target = utils.makeTempDir(DIRECTORY);
  const studyUid = newUid();
  const resources = ['PATIENT1', 'PATIENT2'].map((patientId) => {
    const name = `${patientId}.dcm`;
    fs.writeFileSync(
      path.join(target, name),
      buildSyntheticDicom({
        patientId,
        studyUid,
        seriesUid: newUid(),
        sopUid: newUid(),
        instanceNumber: 1,
        imageOrientationPatient: [1, 0, 0, 0, 1, 0],
        imagePositionPatient: [0, 0, 0],
      })
    );
    return { url: `tmp/${DIRECTORY}/${name}`, name };
  });
  await utils.writeManifestToFile({ resources }, MANIFEST);
  await volview.open(`?urls=[tmp/${MANIFEST}]`);

  const cards = page.locator('.volume-card');
  const patients = page.locator('.patient-header-name');
  await expect(cards).toHaveCount(2);
  await expect(patients).toHaveCount(1);

  await page.locator('.study-selector input').check();
  await page
    .locator('#patient-data-studies')
    .locator('xpath=preceding-sibling::*[1]')
    .locator('button')
    .click();
  await expect(cards).toHaveCount(0);
  await expect(patients).toHaveCount(0);
});
