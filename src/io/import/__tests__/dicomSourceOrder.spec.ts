import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { readBytes } from '@/src/dicom/core/source/byteSource';
import { fileToDataSource } from '@/src/io/import/dataSource';
import { importDataSources } from '@/src/io/import/importDataSources';
import { useDicomRuntimeStore } from '@/src/store/dicom-runtime';
import { turn, until } from '@/tests/dicomVolumeFixtures';
import {
  sliceFor,
  sopsOfDataset,
} from '@/src/store/__tests__/dicomImportFixtures';

/**
 * Header reads of files whose bytes are their SOP Instance UID, each read
 * held until the test releases it. The instances are same-size secondary
 * captures with neither a position nor an Instance Number, which the planner
 * keeps in the order it receives them.
 */
function heldHeaderReads() {
  const held = new Map<string, () => void>();
  vi.spyOn(useDicomRuntimeStore().runtime, 'readInstance').mockImplementation(
    async (source, signal) => {
      const sop = new TextDecoder().decode(await readBytes(source, signal));
      await new Promise<void>((resolve) => held.set(sop, resolve));
      return sliceFor({
        sop,
        source,
        tags: {
          [Tags.SOPClassUID]: '1.2.840.10008.5.1.4.1.1.7',
          [Tags.BitsAllocated]: '16',
          [Tags.ImagePositionPatient]: '',
          [Tags.InstanceNumber]: '',
        },
      });
    }
  );
  return held;
}

describe('importDataSources with DICOM files', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('plans DICOM instances in source order whatever order their headers arrive', async () => {
    const held = heldHeaderReads();
    const sops = ['1.9.1', '1.9.2', '1.9.3'];
    const imported = importDataSources(
      sops.map((sop) => fileToDataSource(new File([sop], `${sop}.dcm`)))
    );

    await until(() => held.size === sops.length);
    // Each released read settles before the next is released.
    for (const sop of [...sops].reverse()) {
      held.get(sop)!();
      await turn();
    }

    const loaded = (await imported).filter((result) => result.type === 'data');
    expect(loaded).toHaveLength(1);
    expect(sopsOfDataset(loaded[0].dataSource)).toEqual(sops);
  });
});
