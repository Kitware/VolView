import v8 from 'node:v8';
import vm from 'node:vm';
import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';

import { fromBlob, type ByteSource } from '@/src/dicom/core/source/byteSource';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import type { WholeInstanceDecode } from '@/src/dicom/core/pixels/pixelDecoder';
import DicomVolumeImage from '@/src/core/streaming/dicomVolumeImage';
import { useDatasetStore } from '@/src/store/datasets';
import {
  useDICOMStore,
  type ImportInstancesDeps,
} from '@/src/store/datasets-dicom';
import { untilLoaded } from '@/src/composables/untilLoaded';
import { defer } from '@/src/utils';
import { mergingInstances } from '@/tests/dicomOrientationFixtures';
import {
  ALLOCATION_FAILURE,
  cineFor,
  imageFactory,
  instanceNumberDecoder,
  membersOf,
  onlyFailure,
  onlyId,
  OTHER_SERIES_UID,
  recordWarnings,
  SERIES_UID,
  sliceFor,
  sliceValues,
  sopOf,
  STUDY_UID,
  unallocatableFor,
} from '@/src/store/__tests__/dicomImportFixtures';

/** Fails every read, as an expired URL or an unreadable file does. */
const unreadable: ByteSource = {
  read: () =>
    new ReadableStream({
      start: (controller) => controller.error(new Error('unreadable')),
    }),
};

/** The source, recording `name` in `reads` each time it is read. */
const recording = (
  source: ByteSource,
  name: string,
  reads: string[]
): ByteSource => ({
  read: (signal, range) => {
    reads.push(name);
    return source.read(signal, range);
  },
});

/** A copy of each slice whose source records its SOP Instance UID when read. */
const copiesOf = (sops: string[]) => {
  const reads: string[] = [];
  const copies = sops.map((sop, z) =>
    sliceFor({
      sop,
      z,
      source: recording(fromBlob(new Blob([sop])), sop, reads),
    })
  );
  return { copies, reads };
};

/** A volume of slices 'a' and 'b', imported and loaded. */
const loadedVolume = async () => {
  const { created, createImage } = imageFactory();
  const id = onlyId(
    useDICOMStore().importInstances(
      [sliceFor({ sop: 'a', z: 0 }), sliceFor({ sop: 'b', z: 1 })],
      { createImage }
    )
  );
  await untilLoaded(id);
  return { id, created, createImage };
};

v8.setFlagsFromString('--expose_gc');
const collectGarbage = vm.runInNewContext('gc') as () => void;

/** Imports a fresh copy of each slice, holding its source only weakly. */
const importWeakCopies = (sops: string[], deps: ImportInstancesDeps) => {
  const sources = sops.map((sop) => fromBlob(new Blob([sop])));
  useDICOMStore().importInstances(
    sops.map((sop, z) => sliceFor({ sop, z, source: sources[z] })),
    deps
  );
  return sources.map((source) => new WeakRef(source));
};

const segmentationFor = (source: ByteSource) =>
  sliceFor({ sop: 'seg', source, tags: { [Tags.Modality]: 'SEG' } });

/** Images whose segmentation reader makes a labelmap of any bytes. */
const segmentationImages = () => {
  const { runtime } = imageFactory();
  return () =>
    new DicomVolumeImage({
      runtime,
      encodeThumbnail: () => '',
      readSegmentation: async () => ({
        image: vtkImageData.newInstance(),
        metadata: { segmentAttributes: [] },
      }),
    });
};

/** A JPEG 2000 slice declaring fewer bits stored than allocated. */
const understatedBits = (sop: string, z: number, series: string) => ({
  ...sliceFor({
    sop,
    z,
    series,
    tags: {
      [Tags.BitsStored]: '8',
      [Tags.BitsAllocated]: '16',
      [Tags.SeriesDescription]:
        series === SERIES_UID ? 'Chest CT' : 'Abdomen CT',
    },
  }),
  transferSyntaxUid: '1.2.840.10008.1.2.4.90',
});

describe('DICOM store incremental import', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('grows the image a re-import adds to and loads the new slice', async () => {
    const { created, createImage } = imageFactory();
    const first = sliceFor({ sop: 'a', z: 0 });
    const second = sliceFor({ sop: 'b', z: 1 });

    const store = useDICOMStore();
    const firstResult = store.importInstances([first], { createImage });
    const id = onlyId(firstResult);
    await untilLoaded(id);
    const secondResult = store.importInstances([second], {
      createImage,
    });
    await untilLoaded(id);

    expect(created).toHaveLength(1);
    const [image] = created;
    expect(membersOf(image)).toEqual(['a', 'b']);
    expect(sliceValues(image)).toEqual([1, 2]);
    expect(onlyId(secondResult)).toBe(id);
    // Every member reports back, so the dataset's provenance stays complete.
    expect(secondResult.volumes[id]).toEqual([first, second]);
  });

  it('builds the volume in planned order, not arrival order', async () => {
    const { created, createImage } = imageFactory();
    const store = useDICOMStore();
    store.importInstances([sliceFor({ sop: 'b', z: 1 })], {
      createImage,
    });
    const id = onlyId(
      store.importInstances([sliceFor({ sop: 'a', z: 0 })], {
        createImage,
      })
    );
    await untilLoaded(id);

    expect(membersOf(created[0])).toEqual(['a', 'b']);
    expect(sliceValues(created[0])).toEqual([1, 2]);
  });

  it('gives one series the same volume id however it is imported', () => {
    const load = (batches: string[][]) => {
      setActivePinia(createPinia());
      const { createImage } = imageFactory();
      const store = useDICOMStore();
      return batches.reduce(
        (_, batch) =>
          onlyId(
            store.importInstances(
              batch.map((sop) => sliceFor({ sop, z: sop.charCodeAt(0) })),
              { createImage }
            )
          ),
        ''
      );
    };

    const oneBatch = load([['a', 'b', 'c']]);
    expect(load([['a'], ['b', 'c']])).toBe(oneBatch);
    expect(load([['b', 'c'], ['a']])).toBe(oneBatch);
    expect(
      load([
        ['a', 'b', 'c'],
        ['a', 'b', 'c'],
      ])
    ).toBe(oneBatch);
  });

  it('keeps one member when the same instance arrives twice', () => {
    const { created, createImage } = imageFactory();
    const original = sliceFor({ sop: 'a', z: 0 });
    const resupplied = sliceFor({ sop: 'a', z: 0 });

    const store = useDICOMStore();
    const first = store.importInstances([original], { createImage });
    const second = store.importInstances([resupplied], { createImage });

    expect(created).toHaveLength(1);
    // Nothing has loaded yet, so the slice is read from the newer copy.
    expect(created[0].getInstances()).toHaveLength(1);
    expect(created[0].getInstances()[0]).toBe(resupplied);
    expect(second.volumes[onlyId(first)]).toEqual([resupplied]);
    expect(store.volumeInfo[onlyId(first)].NumberOfSlices).toBe(1);
  });

  it('loads a slice that failed from the copy a later import brings', async () => {
    const { created, createImage } = imageFactory();
    const store = useDICOMStore();
    const id = onlyId(
      store.importInstances(
        [
          sliceFor({ sop: 'a', z: 0 }),
          sliceFor({ sop: 'b', z: 1, source: unreadable }),
        ],
        { createImage }
      )
    );
    await untilLoaded(id);
    expect(sliceValues(created[0])).toEqual([1, 0]);

    const { copies, reads } = copiesOf(['a', 'b']);
    const result = store.importInstances(copies, { createImage });
    await untilLoaded(id);

    expect(created).toHaveLength(1);
    expect(sliceValues(created[0])).toEqual([1, 2]);
    // The slice that loaded is kept, not read again from its copy.
    expect(reads).toEqual(['b']);
    expect(result.volumes[id][1]).toBe(copies[1]);
  });

  it('keeps a load waiter pending while a re-import restarts a volume that failed a slice', async () => {
    const held = defer<void>();
    const holdingC: WholeInstanceDecode = async (request, signal) => {
      if (sopOf(request.instance) === 'c') await held.promise;
      return instanceNumberDecoder(request, signal);
    };
    const { created, createImage } = imageFactory(holdingC);
    const store = useDICOMStore();
    const id = onlyId(
      store.importInstances(
        [
          sliceFor({ sop: 'a', z: 0, source: unreadable }),
          sliceFor({ sop: 'b', z: 1 }),
          sliceFor({ sop: 'c', z: 2 }),
        ],
        { createImage }
      )
    );
    await new Promise<void>((resolve) => {
      created[0].addEventListener('error', () => resolve());
    });

    let outcome = 'pending';
    const waiter = untilLoaded(id).then(
      () => {
        outcome = 'loaded';
      },
      (error: Error) => {
        outcome = error.message;
      }
    );
    store.importInstances(copiesOf(['a', 'b', 'c']).copies, { createImage });
    await new Promise(setImmediate);
    expect(outcome).toBe('pending');

    held.resolve();
    await waiter;
    expect(outcome).toBe('loaded');
    expect(sliceValues(created[0])).toEqual([1, 2, 3]);
  });

  it('loads a failed SEG from the copy a later import brings', async () => {
    const createImage = segmentationImages();
    const store = useDICOMStore();
    const id = onlyId(
      store.importInstances([segmentationFor(unreadable)], { createImage })
    );
    await expect(untilLoaded(id)).rejects.toThrow('Image did not load');

    const reads: string[] = [];
    const copy = segmentationFor(
      recording(fromBlob(new Blob(['seg'])), 'copy', reads)
    );
    store.importInstances([copy], { createImage });
    await untilLoaded(id);

    expect(reads).toEqual(['copy']);
  });

  it('leaves a loaded SEG untouched when its instance arrives again', async () => {
    const createImage = segmentationImages();
    const store = useDICOMStore();
    const reads: string[] = [];
    const id = onlyId(
      store.importInstances(
        [
          segmentationFor(
            recording(fromBlob(new Blob(['seg'])), 'first', reads)
          ),
        ],
        { createImage }
      )
    );
    await untilLoaded(id);

    const copy = segmentationFor(
      recording(fromBlob(new Blob(['seg'])), 'copy', reads)
    );
    store.importInstances([copy], { createImage });
    await untilLoaded(id);

    expect(reads).toEqual(['first']);
  });

  it('plays a failed cine clip from the copy a later import brings', async () => {
    const clip = cineFor('clip');
    const store = useDICOMStore();
    const id = onlyId(store.importInstances([{ ...clip, source: unreadable }]));
    await expect(untilLoaded(id)).rejects.toThrow('Image did not load');

    const reads: string[] = [];
    const copy = { ...clip, source: recording(clip.source, 'copy', reads) };
    store.importInstances([copy]);
    await untilLoaded(id);

    expect(reads).toContain('copy');
  });

  it('plays a cine clip from a copy supplied while its first read is in flight', async () => {
    const clip = cineFor('clip');
    const reads: string[] = [];
    let failFirst: (error: Error) => void = () => {};
    const pending: ByteSource = {
      read: () => {
        reads.push('first');
        return new ReadableStream({
          start: (controller) => {
            failFirst = (error) => controller.error(error);
          },
        });
      },
    };
    const store = useDICOMStore();
    const id = onlyId(store.importInstances([{ ...clip, source: pending }]));

    const copy = { ...clip, source: recording(clip.source, 'copy', reads) };
    store.importInstances([copy]);
    failFirst(new Error('offline'));
    await untilLoaded(id);

    expect(reads).toEqual(['first', 'copy']);
  });

  it('leaves a loaded volume untouched when its instances arrive again', async () => {
    const { id, created, createImage } = await loadedVolume();
    const [image] = created;
    const volume = image.getVolume();

    const { copies } = copiesOf(['a', 'b']);
    const result = useDICOMStore().importInstances(copies, { createImage });

    expect(created).toHaveLength(1);
    expect(image.getVolume()).toBe(volume);
    expect(image.isLoading()).toBe(false);
    expect(result.volumes[id][0]).not.toBe(copies[0]);
    expect(result.supplied[id][0]).toBe(copies[0]);
  });

  it('lets go of copies re-imported onto a loaded volume', async () => {
    const { createImage } = await loadedVolume();

    const copies = importWeakCopies(['a', 'b'], { createImage });
    // A weakly held object stays alive until the current job ends.
    await new Promise(setImmediate);
    collectGarbage();

    expect(copies.filter((copy) => copy.deref() !== undefined).length).toBe(0);
  });

  it('lets go of a copy re-imported onto a loaded cine clip', async () => {
    const store = useDICOMStore();
    const id = onlyId(store.importInstances([cineFor('clip')]));
    await untilLoaded(id);

    const copy = (() => {
      const source = fromBlob(new Blob([new Uint8Array(8)]));
      store.importInstances([{ ...cineFor('clip'), source }]);
      return new WeakRef(source);
    })();
    await new Promise(setImmediate);
    collectGarbage();

    expect(copy.deref()).toBeUndefined();
  });

  it('counts every member of the volume after a re-import', () => {
    const { createImage } = imageFactory();
    const store = useDICOMStore();

    const first = store.importInstances([sliceFor({ sop: 'a', z: 0 })], {
      createImage,
    });
    store.importInstances([sliceFor({ sop: 'b', z: 1 })], {
      createImage,
    });

    expect(store.volumeInfo[onlyId(first)].NumberOfSlices).toBe(2);
  });

  it('splits incompatible instances of one series into two volumes', () => {
    const { created, createImage } = imageFactory();
    const scout = sliceFor({ sop: 'scout', rows: '8', z: 0 });
    const slices = [sliceFor({ sop: 'a', z: 0 }), sliceFor({ sop: 'b', z: 1 })];

    const store = useDICOMStore();
    const result = store.importInstances([scout, ...slices], {
      createImage,
    });

    expect(created).toHaveLength(2);
    const ids = Object.keys(result.volumes);
    expect(ids).toHaveLength(2);
    expect(Object.values(result.volumes)).toContainEqual([scout]);
    expect(Object.values(result.volumes)).toContainEqual(slices);

    expect(ids.map((id) => store.volumeInfo[id].NumberOfSlices).sort()).toEqual(
      [1, 2]
    );
    expect(store.studyVolumes.get(STUDY_UID)!.sort()).toEqual([...ids].sort());
  });

  it('rebuilds a removed series from the instances the re-import brings', () => {
    const { created, createImage } = imageFactory();
    const store = useDICOMStore();
    const original = sliceFor({ sop: 'a', z: 0 });

    const id = onlyId(store.importInstances([original], { createImage }));
    useDatasetStore().remove(id);

    const resupplied = sliceFor({ sop: 'a', z: 0 });
    const reimported = onlyId(
      store.importInstances([resupplied], { createImage })
    );

    expect(reimported).toBe(id);
    expect(created).toHaveLength(2);
    // Identity, not shape: the forgotten instance is an equal but stale object.
    expect(created[1].getInstances()).toHaveLength(1);
    expect(created[1].getInstances()[0]).toBe(resupplied);
  });

  it('keeps loaded volumes when a later instance would merge them', () => {
    const { createImage } = imageFactory();
    const store = useDICOMStore();
    const { between, straight, tilted } = mergingInstances(sliceFor);

    const first = store.importInstances([straight, tilted], { createImage });
    const ids = Object.keys(first.volumes);
    expect(ids).toHaveLength(2);

    const bridged = store.importInstances([between], { createImage });
    const added = onlyId(bridged);

    expect(ids).not.toContain(added);
    expect(bridged.volumes[added]).toEqual([between]);
    expect(store.studyVolumes.get(STUDY_UID)!.sort()).toEqual(
      [...ids, added].sort()
    );
  });

  it('lets a corrected re-import replace the instance a failed import brought', () => {
    const { created, createImage } = imageFactory();
    const store = useDICOMStore();
    expect(
      onlyFailure(
        store.importInstances([unallocatableFor({ sop: 'a' })], { createImage })
      )
    ).toMatch(ALLOCATION_FAILURE);

    // Moved, so a registered failed copy would make this one a conflict.
    const corrected = sliceFor({ sop: 'a', rows: '8', z: 2 });
    store.importInstances([corrected], { createImage });

    // Identity, not shape: the failed import must not pin its instance.
    expect(created).toHaveLength(1);
    expect(created[0].getInstances()).toEqual([corrected]);
    expect(created[0].getInstances()[0]).toBe(corrected);
  });

  it('keeps two series in one batch apart', () => {
    const { createImage } = imageFactory();
    const first = sliceFor({ sop: 'a', series: SERIES_UID });
    const second = sliceFor({ sop: 'b', series: OTHER_SERIES_UID });

    const store = useDICOMStore();
    const result = store.importInstances([first, second], {
      createImage,
    });

    const ids = Object.keys(result.volumes);
    expect(ids).toHaveLength(2);
    expect(
      ids.map((id) => store.volumeInfo[id].SeriesInstanceUID).sort()
    ).toEqual([SERIES_UID, OTHER_SERIES_UID].sort());
  });

  it('names the volume in an allocation warning and does not repeat it when the volume grows', () => {
    const { createImage } = imageFactory();
    const { warnings, warn } = recordWarnings();
    const store = useDICOMStore();

    store.importInstances(
      [
        understatedBits('a', 0, SERIES_UID),
        understatedBits('b', 0, OTHER_SERIES_UID),
      ],
      { createImage, warn }
    );
    store.importInstances([understatedBits('c', 1, SERIES_UID)], {
      createImage,
      warn,
    });

    expect(warnings).toEqual([
      ['JPEG 2000 bit depth', expect.stringMatching(/^Chest CT: /)],
      ['JPEG 2000 bit depth', expect.stringMatching(/^Abdomen CT: /)],
    ]);
  });

  it('warns again when the user drops a volume they deleted', () => {
    const { createImage } = imageFactory();
    const { warnings, warn } = recordWarnings();
    const store = useDICOMStore();
    const drop = () =>
      onlyId(
        store.importInstances([understatedBits('a', 0, SERIES_UID)], {
          createImage,
          warn,
        })
      );

    useDatasetStore().remove(drop());
    drop();

    expect(warnings.map(([title]) => title)).toEqual([
      'JPEG 2000 bit depth',
      'JPEG 2000 bit depth',
    ]);
  });
});
