import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { enableAutoUnmount, shallowMount } from '@vue/test-utils';

import PatientBrowser from '@/src/components/PatientBrowser.vue';
import { useDICOMStore } from '@/src/store/datasets-dicom';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import {
  imageFactory,
  PATIENT_ID,
  sliceFor,
  temporalPhases,
} from '@/src/store/__tests__/dicomImportFixtures';

enableAutoUnmount(afterEach);

const mountBrowser = () =>
  shallowMount(PatientBrowser, {
    props: { patientKey: PATIENT_ID },
    global: {
      renderStubDefaultSlot: true,
      stubs: {
        PatientStudyVolumeBrowser: false,
        GroupableItem: {
          template: '<div><slot :active="false" :select="() => {}" /></div>',
        },
      },
    },
  });

describe('PatientBrowser', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('lists the parts of a split series in numeric order', () => {
    const { createImage } = imageFactory();
    useDICOMStore().importInstances(temporalPhases(12).flat(), {
      createImage,
    });

    const cards = mountBrowser().findAll('.series-desc');

    expect(cards.map((card) => card.text())).toEqual(
      Array.from(
        { length: 12 },
        (_, index) => `Imported series (phase ${index + 1})`
      )
    );
  });

  it('lists a part imported first in its place once the series splits', () => {
    const { createImage } = imageFactory();
    const [first, second, third] = temporalPhases(3);
    useDICOMStore().importInstances(second, { createImage });
    useDICOMStore().importInstances([...first, ...third], { createImage });

    const cards = mountBrowser().findAll('.series-desc');

    expect(cards.map((card) => card.text())).toEqual([
      'Imported series (phase 1)',
      'Imported series (phase 2)',
      'Imported series (phase 3)',
    ]);
  });

  it.each([
    ['in one import', (series: Instance[][]) => [series.flat()]],
    [
      'one series at a time, last first',
      (series: Instance[][]) => [...series].reverse(),
    ],
  ])(
    "lists a study's series by Series Number, then Series Instance UID, %s",
    (_order, imports) => {
      const { createImage } = imageFactory();
      const numbered = (sop: string, number: string, uid: string) => [
        sliceFor({
          sop,
          series: `1.2.826.0.1.3680043.9.${uid}`,
          tags: {
            [Tags.SeriesNumber]: number,
            [Tags.SeriesDescription]: sop,
          },
        }),
      ];
      const series = [
        temporalPhases(2).flat(),
        numbered('Ten', '10', '8'),
        numbered('Seven, lower UID', '7', '6'),
        numbered('Unnumbered', '', '5'),
        numbered('Two', '2', '4'),
      ];
      imports(series).forEach((batch) =>
        useDICOMStore().importInstances(batch, { createImage })
      );

      const cards = mountBrowser().findAll('.series-desc');

      expect(cards.map((card) => card.text())).toEqual([
        'Two',
        'Seven, lower UID',
        'Imported series (phase 1)',
        'Imported series (phase 2)',
        'Ten',
        'Unnumbered',
      ]);
    }
  );

  it('shows a volume its slice count and a segmentation none', () => {
    const { createImage } = imageFactory();
    const segmentation = sliceFor({
      sop: 'seg',
      series: 'seg-series',
      tags: {
        [Tags.Modality]: 'SEG',
        [Tags.NumberOfFrames]: '300',
        [Tags.SeriesDescription]: 'Segmentation',
      },
    });
    useDICOMStore().importInstances([sliceFor({ sop: 'mr' }), segmentation], {
      createImage,
    });

    const cards = mountBrowser().findAll('.volume-card');

    expect(
      Object.fromEntries(
        cards.map((card) => [
          card.find('.series-desc').text(),
          card.text().match(/\[\d+\]/)?.[0] ?? 'none',
        ])
      )
    ).toEqual({ 'Imported series': '[1]', Segmentation: 'none' });
  });
});
