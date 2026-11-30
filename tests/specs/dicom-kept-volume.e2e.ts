import * as path from 'path';
import { test, expect } from '../fixtures';
import { newUid } from './syntheticDicom';

// Slice counts avoid the 4 pixel rows and columns that every label shares.
const LOADED = [
  { number: 1, firstSliceZ: 0, sliceCount: 4 },
  { number: 2, firstSliceZ: 10, sliceCount: 1 },
];
const LATER = [{ number: 2, firstSliceZ: 0, sliceCount: 3 }];
const MANIFEST_NAME = 'dicom-kept-volume.json';

test('keeps a loaded volume whole and says so when later files of its series would regroup it', async ({
  volview,
  utils,
  scratch,
}) => {
  const uids = { studyUid: newUid(), seriesUid: newUid() };
  const resources = utils.writeAcquisitions('kept-volume-loaded', uids, LOADED);
  const later = utils
    .writeAcquisitions('kept-volume-later', uids, LATER)
    .map(({ name }) => scratch.path(path.join('kept-volume-later', name)));
  await utils.writeManifestToFile({ resources }, MANIFEST_NAME);
  await volview.open(`?urls=[tmp/${MANIFEST_NAME}]`);
  await volview.waitForViews();
  await volview.waitForVolumeCardSliceCounts([5]);

  const showing = (sliceCount: number) =>
    expect(
      volview.views2D
        .locator('.slice-label', { hasText: new RegExp(`/${sliceCount}\\s*$`) })
        .first()
    ).toBeVisible();

  await utils.dropFiles(later);
  await volview.waitForVolumeCardSliceCounts([3, 5]);

  await volview.volumeCards.filter({ hasText: '[3]' }).click();
  await showing(3);
  await volview.volumeCards.filter({ hasText: '[5]' }).click();
  await showing(5);
  await volview.waitForViewsLoaded();
  expect(await volview.getNotificationTitles()).toEqual([
    'A DICOM series did not load as one sound volume',
  ]);
});
