// Clips in encodings other than native and JPEG Baseline RGB, and a session
// saved while such a file still loaded as a volume.
import type { Page } from '@playwright/test';
import createLibJpegTurbo from '@cornerstonejs/codec-libjpeg-turbo-8bit/wasmjs';
import { test, expect } from '../fixtures';
import type { VolViewPage } from '../pageobjects/volview.page';
import { expectCenterPixel, type CineUtils } from './cineTestUtils';
import {
  buildSyntheticCineDicom,
  combine,
  newUid,
  RLE_LOSSLESS,
  uniformRleFrame,
} from './syntheticDicom';

const ROWS = 48;
const COLS = 64;

const rleFrame = (value: number) => uniformRleFrame(value, ROWS * COLS);

/** A grayscale JPEG Baseline frame whose samples all hold `value`. */
async function grayJpegFrame(value: number) {
  const { JPEGEncoder } = await createLibJpegTurbo();
  const encoder = new JPEGEncoder();
  try {
    encoder.setQuality(95);
    encoder.setProgressive(false);
    encoder
      .getDecodedBuffer({
        width: COLS,
        height: ROWS,
        bitsPerSample: 8,
        componentCount: 1,
        isSigned: false,
        isUsingColorTransform: false,
      })
      .fill(value);
    encoder.encode();
    const encoded = encoder.getEncodedBuffer().slice();
    return combine(encoded, new Uint8Array(encoded.length % 2));
  } finally {
    encoder.delete();
  }
}

const clipFile = (
  transferSyntaxUid: string,
  frames: Uint8Array[],
  photometricInterpretation = 'MONOCHROME2'
) =>
  buildSyntheticCineDicom({
    studyUid: newUid(),
    seriesUid: newUid(),
    sopUid: newUid(),
    rows: ROWS,
    cols: COLS,
    transferSyntaxUid,
    photometricInterpretation,
    encapsulated: { frames: frames.map((frame) => [frame]) },
  });

const expectGray = (page: Page, gray: number) =>
  expectCenterPixel(
    page,
    [gray, gray, gray],
    `Expected the clip's center pixel to show gray ${gray}`
  );

/** Shows each frame in turn and checks it shows `grays[frame]`. */
async function expectFrames(
  page: Page,
  volview: VolViewPage,
  cine: CineUtils,
  grays: number[]
) {
  await expect(page.locator('.play-controls').first()).toBeVisible();
  await cine.waitForFrame(1);
  await expectGray(page, grays[0]);
  await volview.focusFirst2DView();
  for (const gray of grays.slice(1)) {
    await cine.advanceCineFrame();
    await expectGray(page, gray);
  }
}

test.describe('Cine clips in other encodings', () => {
  test('plays an RLE Lossless clip', async ({
    page,
    volview,
    utils,
    cine,
    scratch,
  }) => {
    const fileName = `cine-rle-${Date.now()}.dcm`;
    scratch.writeFile(
      fileName,
      clipFile(RLE_LOSSLESS, [rleFrame(40), rleFrame(120), rleFrame(200)])
    );
    await utils.openFileThroughManifest(fileName, `${fileName}.json`);
    await volview.waitForViews();

    await expectFrames(page, volview, cine, [40, 120, 200]);
    expect(await volview.getNotificationsCount()).toEqual(0);
  });

  test('shows a MONOCHROME1 JPEG clip inverted', async ({
    page,
    volview,
    utils,
    cine,
    scratch,
  }) => {
    const fileName = `cine-monochrome1-${Date.now()}.dcm`;
    scratch.writeFile(
      fileName,
      clipFile(
        '1.2.840.10008.1.2.4.50',
        [await grayJpegFrame(50), await grayJpegFrame(180)],
        'MONOCHROME1'
      )
    );
    await utils.openFileThroughManifest(fileName, `${fileName}.json`);
    await volview.waitForViews();

    await expectFrames(page, volview, cine, [205, 75]);
    expect(await volview.getNotificationsCount()).toEqual(0);
  });

  test('restores a session that saved a clip as a volume, without its slice state', async ({
    page,
    volview,
    utils,
    scratch,
  }) => {
    const fileName = `cine-saved-as-volume-${Date.now()}.dcm`;
    scratch.writeFile(
      fileName,
      clipFile(RLE_LOSSLESS, [rleFrame(40), rleFrame(120), rleFrame(200)])
    );
    // What a session saved while the file loaded as a three-slice volume
    // holds: a rectangle on its second slice.
    const sessionName = `${fileName}.volview.zip`;
    await utils.writeManifestToZip(
      {
        version: '6.1.0',
        dataSources: [{ id: 0, type: 'uri', uri: `/tmp/${fileName}` }],
        tools: {
          rectangles: {
            tools: [
              {
                imageID: '0',
                frameOfReference: {
                  planeNormal: [0, 0, 1],
                  planeOrigin: [0, 0, 1],
                },
                slice: 1,
                firstPoint: [10, 10, 1],
                secondPoint: [30, 30, 1],
                label: 'lesion',
              },
            ],
            labels: {
              lesion: {
                labelName: 'lesion',
                color: 'red',
                strokeWidth: 1,
                fillColor: 'transparent',
              },
            },
          },
        },
      },
      sessionName
    );

    await volview.open(`?urls=[tmp/${sessionName}]`);
    await volview.waitForViews();
    await expect(page.locator('.play-controls').first()).toBeVisible();
    await expectGray(page, 40);

    expect(await volview.getNotificationTitles()).toEqual([
      'Some scene content could not be restored',
    ]);
    await page.locator('.message-center .warn-message').click();
    await expect(page.locator('.message-center .details')).toContainText(
      `${fileName} (loaded as a clip; the annotations, segmentations, layers and view settings saved on it were not restored)`
    );
  });
});
