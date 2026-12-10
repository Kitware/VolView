import { describe, expect, it } from 'vitest';
import { instanceAdmission } from '../instanceAdmission';
import { SOP_CLASS_RT_DOSE, Tags } from '../../metadata/dicomTags';
import { datasetFromTags, instanceFor } from '@/tests/dicomDataset';
import { pixelInstance } from '../../pixels/__tests__/pixelFixture';

const headerOf = (tags: Record<string, string>) =>
  instanceFor(datasetFromTags(Object.entries(tags)));

describe('instanceAdmission', () => {
  it('admits an instance whose pixels can be decoded', async () => {
    const { instance } = await pixelInstance();

    expect(instanceAdmission(instance)).toEqual({ kind: 'image' });
  });

  it('admits an RT Dose grid', async () => {
    const { instance } = await pixelInstance({
      sopClassUid: SOP_CLASS_RT_DOSE,
      modality: 'RTDOSE',
      bitsAllocated: 32,
    });

    expect(instanceAdmission(instance)).toEqual({ kind: 'image' });
  });

  // The header reader stops at Modality for these, so Rows is never read.
  it.each(['RTSTRUCT', 'RTPLAN', 'RTRECORD'])(
    'skips a radiotherapy object of modality %s on its modality',
    (modality) => {
      expect(
        instanceAdmission(headerOf({ [Tags.Modality]: modality }))
      ).toEqual({ kind: 'skipped', reason: 'unsupported-modality', modality });
    }
  );

  it('skips an object that holds no image', () => {
    expect(instanceAdmission(headerOf({ [Tags.Modality]: 'SR' }))).toEqual({
      kind: 'skipped',
      reason: 'no-image',
      modality: 'SR',
    });
  });

  it('refuses an image whose header cannot be decoded', () => {
    expect(
      instanceAdmission(
        headerOf({ [Tags.Modality]: 'RTIMAGE', [Tags.Rows]: '0' })
      )
    ).toEqual({
      kind: 'refused',
      reason:
        'its Rows, Columns or Samples per Pixel is not a positive integer',
    });
  });
});
