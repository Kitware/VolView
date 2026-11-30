import { afterEach, beforeEach, expect, it } from 'vitest';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { createVuetify } from 'vuetify';
import VolumeInfoCard from '@/src/components/VolumeInfoCard.vue';
import { useDICOMStore } from '@/src/store/datasets-dicom';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import {
  imageFactory,
  sliceFor,
} from '@/src/store/__tests__/dicomImportFixtures';

enableAutoUnmount(afterEach);
beforeEach(() => setActivePinia(createPinia()));

const slicesRow = (imageId: string) => {
  const row = mount(VolumeInfoCard, {
    props: { imageId },
    global: { plugins: [createVuetify()] },
  }).find('[data-testid="volume-info-Slices"]');
  return row.exists() ? row.text() : 'none';
};

it('counts a volume its slices and a segmentation none', () => {
  const { createImage } = imageFactory();
  const segmentation = sliceFor({
    sop: 'seg',
    series: 'seg-series',
    tags: {
      [Tags.Modality]: 'SEG',
      [Tags.NumberOfFrames]: '300',
    },
  });
  const { volumes } = useDICOMStore().importInstances(
    [sliceFor({ sop: 'mr' }), segmentation],
    { createImage }
  );

  const rows = Object.entries(volumes).map(([id, members]) => [
    members.includes(segmentation) ? 'segmentation' : 'volume',
    slicesRow(id),
  ]);

  expect(Object.fromEntries(rows)).toEqual({
    volume: 'Slices1',
    segmentation: 'none',
  });
});
