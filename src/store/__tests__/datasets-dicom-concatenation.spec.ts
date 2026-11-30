import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

import { fromBlob } from '@/src/dicom/core/source/byteSource';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import type { WholeInstanceDecode } from '@/src/dicom/core/pixels/pixelDecoder';
import { concatenation } from '@/src/dicom/core/volume/__tests__/enhancedFixture';
import { useDICOMStore } from '@/src/store/datasets-dicom';
import { untilLoaded } from '@/src/composables/untilLoaded';
import { instanceFor } from '@/tests/dicomDataset';
import {
  imageFactory,
  onlyId,
  SERIES_UID,
  sliceValues,
  sopOf,
  STUDY_UID,
} from '@/src/store/__tests__/dicomImportFixtures';

const ZS = [[10, 13], [16, 19, 22], [25]];

/** The parts of one concatenation, each source spelling its frames' z positions. */
const parts = () =>
  concatenation(ZS, {
    [Tags.StudyInstanceUID]: STUDY_UID,
    [Tags.SeriesInstanceUID]: SERIES_UID,
    [Tags.Modality]: 'CT',
  }).map((dataset, index) =>
    instanceFor(dataset, fromBlob(new Blob([ZS[index].join(',')])))
  );

/** Fills each frame with the value its source spells, recording each part decoded. */
const spelledFrames =
  (decoded: string[]): WholeInstanceDecode =>
  async ({ instance, bytes }) => {
    const values = new TextDecoder().decode(bytes).split(',').map(Number);
    decoded.push(sopOf(instance)!);
    return {
      size: [2, 2, values.length],
      components: 1,
      data: Uint16Array.from(values.flatMap((value) => Array(4).fill(value))),
    };
  };

describe('DICOM store concatenations', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('imports the parts of a concatenation as one volume in frame order', async () => {
    const decoded: string[] = [];
    const { created, createImage } = imageFactory(spelledFrames(decoded));
    const [first, second, third] = parts();

    const result = useDICOMStore().importInstances([third, first, second], {
      createImage,
    });
    const id = onlyId(result);
    await untilLoaded(id);

    expect(result.volumes[id]).toEqual([first, second, third]);
    expect(sliceValues(created[0])).toEqual(ZS.flat());
  });

  it('grows the volume when its other parts arrive in a later import', async () => {
    const decoded: string[] = [];
    const { created, createImage } = imageFactory(spelledFrames(decoded));
    const [first, second, third] = parts();
    const store = useDICOMStore();
    const id = onlyId(store.importInstances([second], { createImage }));
    await untilLoaded(id);

    const result = store.importInstances([third, first], { createImage });
    await untilLoaded(id);

    expect(onlyId(result)).toBe(id);
    expect(created).toHaveLength(1);
    expect(result.volumes[id]).toEqual([first, second, third]);
    expect(sliceValues(created[0])).toEqual(ZS.flat());
    expect(decoded.sort()).toEqual([first, second, third].map(sopOf).sort());
  });
});
