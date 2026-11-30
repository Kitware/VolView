import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

import { untilLoaded } from '@/src/composables/untilLoaded';
import {
  useDICOMStore,
  getDisplayName,
  type ImportInstancesResult,
} from '@/src/store/datasets-dicom';
import {
  ALLOCATION_FAILURE,
  cineFor,
  imageFactory,
  membersOf,
  onlyFailure,
  onlyId,
  SERIES_UID,
  sliceFor,
  sliceValues,
  sopOf,
  splitting,
  unallocatableFor,
} from '@/src/store/__tests__/dicomImportFixtures';

/** Loads the pair a later batch would split. */
const loadSplittablePair = () => {
  const instances = splitting();
  const loaded = imageFactory();
  const store = useDICOMStore();
  const id = onlyId(
    store.importInstances([instances.one, instances.three], {
      createImage: loaded.createImage,
    })
  );
  return { ...instances, store, loaded, id };
};

const failedSops = ({ failures }: ImportInstancesResult) =>
  failures.map(({ instances }) => instances.map(sopOf));

/** Loads and decodes one slice, then fails a batch that would grow it. */
const failBesideLoaded = async () => {
  const { created, createImage } = imageFactory();
  const store = useDICOMStore();
  const first = sliceFor({ sop: 'a', z: 0 });
  const id = onlyId(store.importInstances([first], { createImage }));
  await untilLoaded(id);

  const second = sliceFor({ sop: 'b', z: 1 });
  const result = store.importInstances(
    [second, unallocatableFor({ sop: 'scout', z: 3 })],
    { createImage }
  );
  expect(onlyFailure(result)).toMatch(ALLOCATION_FAILURE);
  expect(failedSops(result)).toEqual([['b', 'scout']]);

  return { store, id, first, second, created, createImage, result };
};

describe('DICOM store series commit', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('publishes nothing of a series one of whose collections fails to allocate', () => {
    const { created, createImage } = imageFactory();

    const result = useDICOMStore().importInstances(
      [
        unallocatableFor({ sop: 'scout' }),
        sliceFor({ sop: 'a', z: 0 }),
        sliceFor({ sop: 'b', z: 1 }),
      ],
      { createImage }
    );

    expect(onlyFailure(result)).toMatch(ALLOCATION_FAILURE);
    expect(failedSops(result)).toEqual([['scout', 'a', 'b']]);
    expect(result.volumes).toEqual({});
    expect(created).toEqual([]);
  });

  it('leaves a displayed volume and its decoded pixels as they were when a batch of its series fails', async () => {
    const { first, created, result } = await failBesideLoaded();

    expect(result.volumes).toEqual({});
    expect(created).toHaveLength(1);
    expect(created[0].getInstances()).toEqual([first]);
    expect(sliceValues(created[0])).toEqual([1]);
  });

  it('grows a volume a failed batch left as it was on a later import', async () => {
    const { id, first, second, created, createImage, store } =
      await failBesideLoaded();

    const corrected = sliceFor({ sop: 'scout', rows: '8' });
    const result = store.importInstances([second, corrected], { createImage });

    // Identity, not shape: the failed batch must not pin the instances it brought.
    expect(result.failures).toEqual([]);
    expect(result.volumes[id]).toEqual([first, second]);
    // The first slice is carried across, not decoded again.
    expect(sliceValues(created[0])).toEqual([1, 0]);
    expect(created.map((image) => image.getInstances())).toEqual([
      [first, second],
      [corrected],
    ]);
  });

  it('keeps a loaded volume whole when a batch that would split it fails', () => {
    const { store, loaded, zero, one, two, three } = loadSplittablePair();

    const result = store.importInstances(
      [zero, two, unallocatableFor({ sop: 'scout' })],
      { createImage: imageFactory().createImage }
    );

    expect(onlyFailure(result)).toMatch(ALLOCATION_FAILURE);
    expect(failedSops(result)).toEqual([['sop-0', 'sop-2', 'scout']]);
    expect(result.volumes).toEqual({});
    expect(loaded.created[0].getInstances()).toEqual([one, three]);
  });

  it('keeps a loaded volume whole when a later import would split it', () => {
    const { store, loaded, id, zero, one, two, three } = loadSplittablePair();
    const volume = loaded.created[0].getVolume();

    const result = store.importInstances([zero, two], {
      createImage: loaded.createImage,
    });

    expect(result.volumes[id]).toEqual([one, three]);
    expect(loaded.created).toHaveLength(3);
    expect(loaded.created[0].getVolume()).toBe(volume);
    expect(loaded.created[0].getInstances()).toEqual([one, three]);
    expect(loaded.created.slice(1).map(membersOf).sort()).toEqual([
      ['sop-0'],
      ['sop-2'],
    ]);
  });

  it('publishes no cine clip of a series batch that fails', () => {
    const { createImage } = imageFactory();

    const result = useDICOMStore().importInstances(
      [cineFor('cine'), unallocatableFor({ sop: 'scout' })],
      { createImage }
    );

    expect(failedSops(result)).toEqual([['cine', 'scout']]);
    expect(result.volumes).toEqual({});
  });
});

describe('DICOM record naming', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('commits a nameless series with a usable fallback name', () => {
    const nameless = sliceFor({
      sop: 'nameless',
      tags: { [Tags.SeriesNumber]: '', [Tags.SeriesDescription]: '' },
    });
    const store = useDICOMStore();
    const { created, createImage } = imageFactory();
    const id = onlyId(store.importInstances([nameless], { createImage }));
    expect(created[0].getName()).toBe(SERIES_UID);
    expect(getDisplayName(store.volumeInfo[id])).toBe(SERIES_UID);
  });
});
