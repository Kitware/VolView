// A DICOM series whose instances disagree on Rows/Columns is two datasets, not
// one volume with a rejected slice: the collection planner splits on pixel
// geometry, so the scout lands in its own volume and neither volume reports an
// error.
import { test, expect } from '../fixtures';
import { newUid } from './syntheticDicom';
import type { Utils } from './utils';

const SLICE_COUNT = 5;
const DIR_NAME = 'geometry-split';

function writeSeries(utils: Utils) {
  const studyUid = newUid();
  const seriesUid = newUid();
  return utils.writeDicomFiles(
    DIR_NAME,
    Array.from({ length: SLICE_COUNT }, (_, i) => {
      const scout = i === 0;
      return {
        name: `slice-${i}.dcm`,
        studyUid,
        seriesUid,
        sopUid: newUid(),
        instanceNumber: i + 1,
        imageOrientationPatient: [1, 0, 0, 0, 1, 0],
        imagePositionPatient: [0, 0, i],
        rows: scout ? 8 : 4,
        cols: scout ? 10 : 6,
      };
    })
  );
}

test.describe('DICOM series with instances of two pixel geometries', () => {
  test('splits the scout into its own volume and thumbnails both', async ({
    page,
    volview,
    utils,
  }) => {
    await utils.openManifest(
      writeSeries(utils),
      `${DIR_NAME}-${Date.now()}.json`
    );
    await volview.waitForViews();
    await volview.waitForVolumeCardSliceCounts([1, 4]);

    // A thumbnail needs decoded pixels, so both volumes have loaded by then.
    const thumbnails = page.locator('.volume-card img.v-img__img');
    await expect
      .poll(
        async () => {
          const sources = await thumbnails.evaluateAll((images) =>
            images.map((image) => image.getAttribute('src'))
          );
          return (
            sources.length === 2 &&
            sources.every((src) => !!src && src.startsWith('data:image/'))
          );
        },
        {
          message:
            'expected both volume cards to render a data-URL thumbnail instead of the modality fallback',
        }
      )
      .toBe(true);

    // Splitting is not a failure, so nothing is reported.
    expect(await volview.getNotificationsCount()).toBe(0);
  });
});
