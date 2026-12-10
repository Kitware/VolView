import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, getActivePinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';

import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import {
  cineInstance,
  TS_JPEG_BASELINE,
} from '@/src/core/cine/__tests__/cineFixtures';
import {
  imageFactory,
  onlyId,
  recordWarnings,
  sliceFor,
  STUDY_UID,
} from '@/src/store/__tests__/dicomImportFixtures';
import { ultrasoundRegionSequence } from '@/tests/dicomDataset';
import { useDICOMStore } from '@/src/store/datasets-dicom';
import { getCineImage, isCineImage } from '@/src/core/cine/isCineImage';
import { useImageCacheStore } from '@/src/store/image-cache';
import DicomCineImage from '@/src/core/cine/DicomCineImage';
import type { Instance } from '@/src/dicom/core/instance/readInstance';

const SERIES = {
  [Tags.SeriesNumber]: '7',
  [Tags.SeriesDescription]: 'MONOCHROME1 clip',
};

const JPEG_2000 = '1.2.840.10008.1.2.4.91';

const monochrome1 = () =>
  cineInstance({
    ...SERIES,
    [Tags.PhotometricInterpretation]: 'MONOCHROME1',
  });

beforeEach(() => setActivePinia(createPinia()));

describe('DICOM store cine routing', () => {
  it('plays a MONOCHROME1 clip, which used to load as a volume', () => {
    const { created, createImage } = imageFactory();
    const clip = monochrome1();

    const store = useDICOMStore();
    const result = store.importInstances([clip], { createImage });

    expect(created).toHaveLength(0);
    const id = onlyId(result);
    expect(isCineImage(id)).toBe(true);
    expect(result.volumes[id]).toEqual([clip]);
    expect(store.volumeInfo[id]).toMatchObject({
      NumberOfSlices: 2,
      VolumeID: id,
      Modality: 'US',
      SeriesInstanceUID: 'series-uid',
      SeriesNumber: '7',
      SeriesDescription: 'MONOCHROME1 clip',
      kind: 'cine',
    });
  });

  it('plays a clip as cine from its header alone, whatever its pixels hold', () => {
    const { created, createImage } = imageFactory();
    const malformed = cineInstance(
      {},
      { transferSyntaxUid: TS_JPEG_BASELINE, pixels: new Uint8Array(8) }
    );

    const store = useDICOMStore();
    const id = onlyId(store.importInstances([malformed], { createImage }));

    expect(created).toHaveLength(0);
    expect(store.volumeInfo[id].kind).toBe('cine');
  });

  it('reuses a clip imported twice', () => {
    const { created, createImage } = imageFactory();
    const store = useDICOMStore();
    const first = store.importInstances([monochrome1()], { createImage });
    const repeated = store.importInstances([monochrome1()], { createImage });
    expect(Object.keys(repeated.volumes)).toEqual(Object.keys(first.volumes));
    expect(useImageCacheStore().imageIds).toHaveLength(1);
    expect(created).toHaveLength(0);
  });

  it('keeps playing its own copy of a clip that loaded when a copy in another encoding arrives', async () => {
    const { created, createImage } = imageFactory();
    const store = useDICOMStore();
    const clip = cineInstance();
    const id = onlyId(store.importInstances([clip], { createImage }));
    await vi.waitFor(() =>
      expect(getCineImage(id)?.getStatus()).toBe('complete')
    );

    const result = store.importInstances(
      [cineInstance({}, { transferSyntaxUid: JPEG_2000 })],
      { createImage }
    );

    expect(isCineImage(id)).toBe(true);
    expect(created).toHaveLength(0);
    // The clip reads its own copy, which a saved session names.
    expect(result.volumes[id]).toEqual([clip]);
  });
});

it('imports two same-shaped ultrasound clips as separate playable cine volumes', () => {
  const clips = ['clip-1', 'clip-2'].map((sop) =>
    cineInstance({ [Tags.SOPInstanceUID]: sop })
  );
  const { created, createImage } = imageFactory();
  const store = useDICOMStore();
  const result = store.importInstances(clips, { createImage });
  expect(
    Object.values(result.volumes).map((members) => members.length)
  ).toEqual([1, 1]);
  expect(Object.values(store.volumeInfo).map((info) => info.kind)).toEqual([
    'cine',
    'cine',
  ]);
  expect(created).toHaveLength(0);
});

it("warns once when a clip's first spatial ultrasound region has an unusable delta", () => {
  const uncalibrated = () =>
    cineInstance(
      {},
      {
        elements: [
          ultrasoundRegionSequence([
            { deltaX: '0', deltaY: '0', unitsX: '3', unitsY: '3' },
          ]),
        ],
      }
    );
  const { createImage } = imageFactory();
  const { warnings, warn } = recordWarnings();
  const store = useDICOMStore();

  const id = onlyId(
    store.importInstances([uncalibrated()], { createImage, warn })
  );
  store.importInstances([uncalibrated()], { createImage, warn });

  expect(store.volumeInfo[id].kind).toBe('cine');
  expect(warnings.map(([title]) => title)).toEqual([
    'Invalid ultrasound calibration',
  ]);
});

it('files a clip and a volume of one study under one patient', () => {
  const { createImage } = imageFactory();
  const store = useDICOMStore();
  // An odd-length value is padded with a space, which the reader keeps.
  const padded = {
    [Tags.PatientID]: 'patient-1 ',
    [Tags.StudyInstanceUID]: STUDY_UID,
  };

  store.importInstances([sliceFor({ sop: 'still', tags: padded })], {
    createImage,
  });
  store.importInstances([cineInstance(padded)], { createImage });

  expect(store.patientStudies).toEqual(new Map([['patient-1', [STUDY_UID]]]));
  expect(store.studyVolumes.get(STUDY_UID)).toHaveLength(2);
});

describe('DICOM store image kinds', () => {
  /** The ID an import of `instances` gives them, planned in a store of its own. */
  const plannedId = (instances: Instance[]) => {
    const pinia = getActivePinia();
    setActivePinia(createPinia());
    const { createImage } = imageFactory();
    const id = onlyId(
      useDICOMStore().importInstances(instances, { createImage })
    );
    setActivePinia(pinia!);
    return id;
  };

  it('replaces a volume shown under the ID a clip takes', async () => {
    const clip = cineInstance();
    const id = plannedId([clip]);
    const { createImage } = imageFactory();
    const stale = createImage();
    useImageCacheStore().addProgressiveImage(stale, { id });
    const disposed = vi.spyOn(stale, 'dispose');

    useDICOMStore().importInstances([clip], { createImage });

    expect(getCineImage(id)).toBeInstanceOf(DicomCineImage);
    await nextTick();
    expect(disposed).toHaveBeenCalledOnce();
  });

  it('replaces a clip shown under the ID a volume takes', () => {
    const slice = sliceFor({ sop: 'still' });
    const id = plannedId([slice]);
    useImageCacheStore().addProgressiveImage(
      new DicomCineImage(cineInstance()),
      {
        id,
      }
    );
    const { created, createImage } = imageFactory();

    useDICOMStore().importInstances([slice], { createImage });

    expect(created).toHaveLength(1);
    expect(useImageCacheStore().imageById[id]).toBe(created[0]);
    expect(isCineImage(id)).toBe(false);
  });
});
