import fs from 'node:fs';
import path from 'node:path';
import * as zlib from 'node:zlib';
import { test, expect } from '../fixtures';
import { buildSyntheticDicom, newUid } from './syntheticDicom';

const SIZE = 32;
const SLICES = 16;

function writeCubeSeries(directory: string) {
  const studyUid = newUid();
  const seriesUid = newUid();
  return Array.from({ length: SLICES }, (_, index) => {
    const name = `slice-${index}.dcm`;
    fs.writeFileSync(
      path.join(directory, name),
      buildSyntheticDicom({
        studyUid,
        seriesUid,
        sopUid: newUid(),
        instanceNumber: index + 1,
        rows: SIZE,
        cols: SIZE,
        imageOrientationPatient: [1, 0, 0, 0, 1, 0],
        imagePositionPatient: [0, 0, index],
        pixelValue: 100,
      })
    );
    return { url: `tmp/${path.basename(directory)}/${name}`, name };
  });
}

/** How many voxels the painted region spans along each axis of the saved grid. */
function foregroundSpans(saved: Buffer) {
  const nrrd = saved[0] === 0x1f ? zlib.gunzipSync(saved) : saved;
  const split = nrrd.indexOf('\n\n');
  const header = nrrd.toString('latin1', 0, split);
  const sizes = header
    .match(/^sizes: (.*)$/m)![1]
    .split(' ')
    .map(Number)
    .slice(-3);
  const raw = nrrd.subarray(split + 2);
  const voxels = raw[0] === 0x1f ? zlib.gunzipSync(raw) : raw;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  voxels.forEach((voxel, offset) => {
    if (voxel === 0) return;
    const ijk = [
      offset % sizes[0],
      Math.floor(offset / sizes[0]) % sizes[1],
      Math.floor(offset / (sizes[0] * sizes[1])),
    ];
    ijk.forEach((value, axis) => {
      min[axis] = Math.min(min[axis], value);
      max[axis] = Math.max(max[axis], value);
    });
  });
  return max.map((value, axis) => value - min[axis] + 1);
}

test.describe('3D sphere brush', () => {
  test('a stroke with 3D Sphere on paints into neighboring slices', async ({
    page,
    volview,
    utils,
    segmentation,
    saveDownload,
  }) => {
    const name = 'paint-sphere-brush';
    const directory = utils.makeTempDir(name);
    const manifest = `${name}.json`;
    await utils.writeManifestToFile(
      { resources: writeCubeSeries(directory) },
      manifest
    );
    await volview.open(`?urls=[tmp/${manifest}]`);
    await volview.waitForViews();

    await volview.activatePaint();
    const sphere = page.locator('input[aria-label="3D Sphere"]');
    await sphere.check();
    await expect(sphere).toBeChecked();

    await volview.paintStrokeOnView(volview.views2D.first());
    await segmentation.openAnnotationSegments();
    await volview.clickSaveSegmentsButton();
    const saved = fs.readFileSync(
      await saveDownload(() => volview.saveSegmentsConfirmButton.click())
    );

    // The default size 4 sphere on 1 mm voxels is 4 voxels wide in plane, so
    // its center sits between voxels and slices 2 away fall outside it.
    expect(Math.min(...foregroundSpans(saved))).toBe(3);
  });
});
