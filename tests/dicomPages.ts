import { createHash } from 'node:crypto';
import { expect, type Locator, type Page } from '@playwright/test';

/**
 * The #pixel-hash the fixture pages show for frames of `pixelsPerFrame`
 * samples, frame `i` all `values[i]`: SHA-256 of the samples as Float64.
 */
export const uniformFramesHash = (values: number[], pixelsPerFrame = 16) =>
  createHash('sha256')
    .update(
      Buffer.from(
        Float64Array.from(
          values.flatMap((value) => Array(pixelsPerFrame).fill(value))
        ).buffer
      )
    )
    .digest('hex');

/** A fixture page field of comma-separated numbers. */
export const readNumbers = async (field: Locator) =>
  (await field.innerText()).split(', ').map(Number);

/** Each `expected[i]` is within `tolerance` of `actual[i]`. */
export const expectNear = (
  actual: number[],
  expected: number[],
  tolerance: number
) => {
  for (const [axis, value] of expected.entries()) {
    expect(Math.abs(actual[axis] - value)).toBeLessThanOrEqual(tolerance);
  }
};

export const waitForDicomPage = async (
  page: Page,
  expectedError?: string,
  status = 'complete'
) => {
  const error = page.locator('#error');
  const statusText = page.locator('#status');
  await expect
    .poll(
      async () =>
        (await error.count()) > 0 ||
        ((await statusText.count()) > 0 &&
          (await statusText.innerText()) === status),
      { message: `Expected the DICOM page to reach "${status}" or an error` }
    )
    .toBe(true);
  if (expectedError) {
    await expect(error).toHaveText(expectedError);
    return;
  }
  if ((await error.count()) > 0) throw new Error(await error.innerText());
  await expect(statusText).toHaveText(status);
};

export const openDicomPage = async (
  page: Page,
  url: string,
  expectedError?: string
) => {
  await page.goto(url);
  await waitForDicomPage(page, expectedError);
};
