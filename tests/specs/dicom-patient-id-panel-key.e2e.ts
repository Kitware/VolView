import { test, expect } from '../fixtures';
import { buildSyntheticDicom, newUid } from './syntheticDicom';

const FILE_NAME = 'dicom-patient-id-panel-key.dcm';
const MANIFEST = 'dicom-patient-id-panel-key.json';
const SERIES_UID = newUid();

test('opens the panel of a patient whose ID names a built-in section', async ({
  page,
  scratch,
  utils,
}) => {
  scratch.writeFile(
    FILE_NAME,
    buildSyntheticDicom({
      // Even length, so the tag reader keeps it without a padding space.
      patientId: 'sampleData',
      studyUid: newUid(),
      seriesUid: SERIES_UID,
      sopUid: newUid(),
      instanceNumber: 1,
      imageOrientationPatient: [1, 0, 0, 0, 1, 0],
      imagePositionPatient: [0, 0, 0],
    })
  );
  await utils.openFileThroughManifest(FILE_NAME, MANIFEST);

  await expect(
    page.locator('.volume-card .series-desc'),
    'expected the patient panel to open on its loaded series'
  ).toHaveText([SERIES_UID]);
});
