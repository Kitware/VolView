import * as fs from 'node:fs';
import JSZip from 'jszip';
import { test, expect } from '../fixtures';
import { exactText } from '../pageobjects/volview.page';
import { buildSyntheticDicom, newUid } from './syntheticDicom';

const LOCAL_ZIP = 'session-archive-members-local.zip';
const REMOTE_ZIP = 'session-archive-members-remote.zip';
const STUDY_UID = newUid();

const buildSeries = (seriesNumber: number) => {
  const seriesUid = newUid();
  return [0, 1].map((i) =>
    Buffer.from(
      buildSyntheticDicom({
        studyUid: STUDY_UID,
        seriesUid,
        sopUid: newUid(),
        instanceNumber: i + 1,
        seriesNumber,
        imageOrientationPatient: [1, 0, 0, 0, 1, 0],
        imagePositionPatient: [0, 0, i],
      })
    )
  );
};

// Stored, so a copy of the archive saved in a session holds each slice verbatim.
const zipSeries = (folders: Record<string, Buffer[]>) => {
  const zip = new JSZip();
  Object.entries(folders).forEach(([folder, slices]) =>
    slices.forEach((bytes, i) => zip.file(`${folder}/${i}.dcm`, bytes))
  );
  return zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
};

test.describe('Session with archive members', () => {
  test('saves and restores only the series kept from a dropped zip', async ({
    page,
    scratch,
    utils,
    volview,
  }) => {
    const kept = buildSeries(1);
    const deleted = buildSeries(2);
    const remote = buildSeries(3);
    scratch.writeFile(LOCAL_ZIP, await zipSeries({ kept, deleted }));
    scratch.writeFile(REMOTE_ZIP, await zipSeries({ remote }));

    const cards = page.locator('.volume-card');
    const card = (name: string) =>
      cards.filter({
        has: page.locator('.series-desc', { hasText: exactText(name) }),
      });

    await volview.open(`?urls=[tmp/${REMOTE_ZIP}]`);
    await expect(card('3')).toBeVisible();
    await utils.openThroughDialog(scratch.path(LOCAL_ZIP));
    await expect(cards).toHaveCount(3);

    await card('2').locator('[data-testid="dataset-menu-button"]').click();
    await utils.overlayOption('Delete').click();
    await expect(cards).toHaveCount(2);

    const session = await volview.saveSession();
    const saved = await JSZip.loadAsync(fs.readFileSync(scratch.path(session)));
    const entries = await Promise.all(
      Object.values(saved.files)
        .filter((entry) => !entry.dir)
        .map((entry) => entry.async('nodebuffer'))
    );
    const isSaved = (slice: Buffer) =>
      entries.some((entry) => entry.includes(slice));
    expect(kept.every(isSaved)).toBe(true);
    expect(deleted.some(isSaved)).toBe(false);
    expect(remote.some(isSaved)).toBe(false);

    await volview.open();
    await utils.openThroughDialog(scratch.path(session));
    // Views receive data only after the restore has imported every series.
    await expect(volview.views2D.locator('.slice-label').first()).toBeVisible();
    await expect(cards).toHaveCount(2);
    await expect(card('1')).toBeVisible();
    await expect(card('3')).toBeVisible();
  });
});
