import type { Page } from '@playwright/test';
import { test, expect } from '../fixtures';
import { CINE_VIEW_SELECTOR } from './cineTestUtils';
import { buildSyntheticCineDicom, newUid } from './syntheticDicom';

const SIZE = 16;
const RED = [255, 0, 0];
// The JFIF YCbCr components an encoder stores for pure red.
const STORED_RED = [76, 85, 255];
const TOLERANCE = 6;

// Adobe APP14 with transform 1: the components are YCbCr.
// prettier-ignore
const ADOBE_YCBCR = Uint8Array.from([
  0xff, 0xee, 0x00, 0x0e, 0x41, 0x64, 0x6f, 0x62, 0x65, 0x00, 0x64, 0x00, 0x00,
  0x00, 0x00, 0x01,
]);

// A solid red JPEG whose leading JFIF segment is swapped for `header`.
async function encodeRedJpeg(
  page: Page,
  header: (jfif: Uint8Array) => Uint8Array
) {
  const encoded = await page.evaluate(async (size) => {
    const canvas = new OffscreenCanvas(size, size);
    const context = canvas.getContext('2d')!;
    context.fillStyle = 'rgb(255, 0, 0)';
    context.fillRect(0, 0, size, size);
    const blob = await canvas.convertToBlob({
      type: 'image/jpeg',
      quality: 1,
    });
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  }, SIZE);
  const jpeg = Uint8Array.from(encoded);
  expect([jpeg[2], jpeg[3]]).toEqual([0xff, 0xe0]);
  const app0End = 4 + ((jpeg[4] << 8) | jpeg[5]);
  return Uint8Array.from([
    ...jpeg.subarray(0, 2),
    ...header(jpeg.subarray(2, app0End)),
    ...jpeg.subarray(app0End),
  ]);
}

const centerPixel = (page: Page) =>
  page
    .locator(`${CINE_VIEW_SELECTOR} canvas`)
    .first()
    .evaluate((element) => {
      const source = element as HTMLCanvasElement;
      const pixel = document.createElement('canvas');
      pixel.width = 1;
      pixel.height = 1;
      const context = pixel.getContext('2d')!;
      const x = Math.floor(source.width / 2);
      const y = Math.floor(source.height / 2);
      context.drawImage(source, x, y, 1, 1, 0, 0, 1, 1);
      return Array.from(context.getImageData(0, 0, 1, 1).data.subarray(0, 3));
    });

const CASES = [
  {
    title: 'shows the stored components when no marker names a color space',
    header: () => new Uint8Array(0),
    expected: STORED_RED,
  },
  {
    title: 'shows the stored components despite a JFIF marker',
    header: (jfif: Uint8Array) => jfif,
    expected: STORED_RED,
  },
  {
    title: 'converts components an Adobe marker declares YCbCr',
    header: () => ADOBE_YCBCR,
    expected: RED,
  },
];

test.describe('Cine RGB JPEG frames', () => {
  CASES.forEach(({ title, header, expected }) => {
    test(title, async ({ page, volview, utils, scratch }) => {
      const fileName = `cine-rgb-jpeg-${Date.now()}.dcm`;
      const frame = await encodeRedJpeg(page, header);
      scratch.writeFile(
        fileName,
        buildSyntheticCineDicom({
          studyUid: newUid(),
          seriesUid: newUid(),
          sopUid: newUid(),
          rows: SIZE,
          cols: SIZE,
          rgbJpegFrames: [frame, frame],
        })
      );
      await utils.openFileThroughManifest(
        fileName,
        `cine-rgb-jpeg-${Date.now()}.json`
      );
      await volview.waitForViews();

      await expect
        .poll(async () =>
          (await centerPixel(page)).every(
            (value, channel) => Math.abs(value - expected[channel]) <= TOLERANCE
          )
        )
        .toBe(true);
    });
  });
});
