import { beforeEach, describe, expect, it } from 'vitest';
import { setActivePinia, createPinia } from 'pinia';
import JSZip from 'jszip';
import {
  restoreStateFile,
  completeStateFileRestore,
} from '@/src/io/import/processors/restoreStateFile';
import type { StateFileSetupResult } from '@/src/io/import/common';
import { ManifestSchema } from '@/src/io/state-file/schema';
import { Skip } from '@/src/utils/evaluateChain';
import { restoreNoticeDetails } from '@/src/io/import/__tests__/restoreProcessorFixtures';

// ---------------------------------------------------------------------------
// Regression: a state file whose archive is missing SOME of a dataset's files
// (e.g. one slice of a multi-file DICOM series) must never restore silently
// truncated. The surviving leaves still resolve the dataset, so the
// dataset-level unresolved check alone cannot see the loss — the missing
// members have to be carried through to the consolidated notice themselves.
// ---------------------------------------------------------------------------

const manifest = {
  version: '6.4.0',
  dataSources: [
    { id: 1, type: 'file', fileId: 10, fileType: 'application/octet-stream' },
    { id: 2, type: 'file', fileId: 20, fileType: 'application/octet-stream' },
    { id: 5, type: 'collection', sources: [1, 2] },
  ],
  datasetFilePath: { '10': 'data/10/a.dcm', '20': 'data/20/b.dcm' },
  datasets: [{ id: 'ds-ct', dataSourceId: 5 }],
};

async function stateZipMissingOneMember() {
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify(manifest));
  // Only the first of the two recorded members rides in the archive.
  zip.file('data/10/a.dcm', 'aaaa');
  const blob = await zip.generateAsync({ type: 'blob' });
  return new File([blob], 'session.volview.zip');
}

describe('restore with a partially missing dataset archive', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('reports the missing archive member while the surviving leaves still load', async () => {
    const file = await stateZipMissingOneMember();
    const result = (await restoreStateFile({
      type: 'file',
      file,
      fileType: 'application/zip',
    })) as StateFileSetupResult;

    expect(result.type).toBe('stateFileSetup');
    // The surviving member still becomes a leaf — the dataset partially loads.
    expect(result.dataSources).toHaveLength(1);
    // The missing member is carried out of leaf preparation, not dropped.
    expect(result.missingFiles).toEqual([
      { stateID: 'ds-ct', path: 'data/20/b.dcm' },
    ]);
  });

  it('leaves a saved archive member to extraction, even when the archive holds a manifest', async () => {
    const file = await stateZipMissingOneMember();

    const result = await restoreStateFile({
      type: 'archive',
      path: 'data/10/a.dcm',
      parent: { type: 'file', file, fileType: 'application/zip' },
      stateFileLeaf: { stateID: 'ds-ct' },
    });

    expect(result).toBe(Skip);
  });

  it('the consolidated notice names a member missing from a dataset that still restored', async () => {
    await completeStateFileRestore(
      ManifestSchema.parse(manifest),
      [],
      { 'ds-ct': 'store-ct' }, // the dataset resolved from its surviving files
      { missingFiles: [{ stateID: 'ds-ct', path: 'data/20/b.dcm' }] }
    );

    expect(restoreNoticeDetails()).toContain('b.dcm');
  });

  it('names a dataset that loaded elsewhere by how it loaded, not as missing', async () => {
    await completeStateFileRestore(
      ManifestSchema.parse(manifest),
      [],
      {},
      { loadedElsewhere: { 'ds-ct': 'loaded as 2 volumes' } }
    );

    expect(restoreNoticeDetails()).toContain(
      'image: a.dcm, b.dcm (loaded as 2 volumes'
    );
    expect(restoreNoticeDetails()).toContain('not restored');
    expect(restoreNoticeDetails()).not.toMatch(/image: a\.dcm, b\.dcm\n/);
  });

  it('names the members lost from a dataset that loaded elsewhere', async () => {
    await completeStateFileRestore(
      ManifestSchema.parse(manifest),
      [],
      {},
      {
        missingFiles: [{ stateID: 'ds-ct', path: 'data/20/b.dcm' }],
        failedLeaves: [{ stateID: 'ds-ct', name: 'a.dcm' }],
        loadedElsewhere: {
          'ds-ct':
            'its size, position or orientation changed since the session was saved',
        },
      }
    );

    expect(restoreNoticeDetails()).toContain(
      '- file: b.dcm (dataset restored without it)'
    );
    expect(restoreNoticeDetails()).toContain(
      '- file: a.dcm (failed to load; dataset restored without it)'
    );
  });

  it('names the files in a collection that failed to resolve entirely', async () => {
    await completeStateFileRestore(ManifestSchema.parse(manifest), [], {});

    expect(restoreNoticeDetails()).toContain('image: a.dcm, b.dcm');
    expect(restoreNoticeDetails()).not.toContain('image: ds-ct');
  });
});
