import v8 from 'node:v8';
import vm from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';

import { fromBlob, type ByteSource } from '@/src/dicom/core/source/byteSource';
import { unreadableSource } from '@/tests/byteSourceFixtures';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import type { WholeInstanceDecode } from '@/tests/dicomVolumeFixtures';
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
  storeImporter,
  SERIES_UID,
  sliceFor,
  sliceValues,
  sopLessFileSlice,
  sopOf,
  STUDY_UID,
  unallocatableFor,
} from '@/src/store/__tests__/dicomImportFixtures';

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

/** A volume of slices 'a' and 'b', imported and settled, 'b' read from `bSource`. */
const loadedPair = async (bSource?: ByteSource) => {
  const { created, createImage } = imageFactory();
  const id = onlyId(
    useDICOMStore().importInstances(
      [
        sliceFor({ sop: 'a', z: 0 }),
        sliceFor({ sop: 'b', z: 1, source: bSource }),
      ],
      { createImage }
    )
  );
  await untilLoaded(id);
  return { id, image: created[0], created, createImage };
};

/** A decoder that holds slice `sop` until `held` resolves. */
const holding = (sop: string) => {
  const held = defer<void>();
  const decode: WholeInstanceDecode = async (request, signal) => {
    if (sopOf(request.instance) === sop) await held.promise;
    return instanceNumberDecoder(request, signal);
  };
  return { held, decode };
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
const segmentationImages = () =>
  imageFactory(instanceNumberDecoder, {
    readSegmentation: async () => ({
      image: vtkImageData.newInstance(),
      metadata: { segmentAttributes: [] },
    }),
  }).createImage;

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
    // The running load goes on reading the first copy.
    expect(created[0].getInstances()).toHaveLength(1);
    expect(created[0].getInstances()[0]).toBe(original);
    expect(second.volumes[onlyId(first)]).toEqual([original]);
    expect(second.supplied[onlyId(first)]).toEqual([resupplied]);
    expect(store.volumeInfo[onlyId(first)].NumberOfSlices).toBe(1);
  });

  it('leaves a running load alone when the same files are dropped again', async () => {
    const { held, decode } = holding('b');
    const { created, createImage } = imageFactory(decode);
    const store = useDICOMStore();
    const id = onlyId(
      store.importInstances(
        [sliceFor({ sop: 'a', z: 0 }), sliceFor({ sop: 'b', z: 1 })],
        { createImage }
      )
    );
    const [image] = created;
    const volume = image.getVolume();
    const vtkImage = image.getVtkImageData();
    await new Promise(setImmediate);

    const { copies, reads } = copiesOf(['a', 'b']);
    store.importInstances(copies, { createImage });
    held.resolve();
    await untilLoaded(id);

    expect(created).toHaveLength(1);
    expect(image.getVolume()).toBe(volume);
    expect(image.getVtkImageData()).toBe(vtkImage);
    expect(reads).toEqual([]);
    expect(sliceValues(image)).toEqual([1, 2]);
  });

  it('reads a failed slice again when the same instances are imported again', async () => {
    let reads = 0;
    // Fails its first read, as a dropped connection does.
    const flaky: ByteSource = {
      read: (signal, range) => {
        reads += 1;
        return reads === 1
          ? unreadableSource.read(signal, range)
          : fromBlob(new Blob(['b'])).read(signal, range);
      },
    };
    const { created, createImage } = imageFactory();
    const store = useDICOMStore();
    const instances = [
      sliceFor({ sop: 'a', z: 0 }),
      sliceFor({ sop: 'b', z: 1, source: flaky }),
    ];
    const id = onlyId(store.importInstances(instances, { createImage }));
    await untilLoaded(id);
    expect(created[0].missingSlices).toBe(1);

    store.importInstances(instances, { createImage });
    await untilLoaded(id);

    expect(created).toHaveLength(1);
    expect(reads).toBe(2);
    expect(sliceValues(created[0])).toEqual([1, 2]);
    expect(created[0].missingSlices).toBe(0);
  });

  it('keeps one copy of each file without a SOP Instance UID imported again', async () => {
    const { createImage } = imageFactory();
    const { warnings, warn } = recordWarnings();
    const files = [0, 1, 2].map((z) => new File([`${z}`], `${z}.dcm`));
    const load = () =>
      storeImporter({ createImage, warn })(
        files.map((file, z) => sopLessFileSlice(file, z))
      ).published;
    const [{ dataID }] = load();
    await untilLoaded(dataID);

    load();

    expect(useDICOMStore().volumeInfo[dataID].NumberOfSlices).toBe(3);
    expect(warnings).toEqual([]);
  });

  it('keeps two different files without a SOP Instance UID that share a name, size and time', () => {
    const { createImage } = imageFactory();
    const { warnings, warn } = recordWarnings();
    // Files of a dropped folder tree carry no folder in webkitRelativePath.
    const lastModified = 1_700_000_000_000;
    const files = ['x', 'y'].map(
      (content) => new File([content], 'IM1', { lastModified })
    );

    const { published } = storeImporter(
      { createImage, warn },
      { publish: false }
    )(files.map((file, z) => sopLessFileSlice(file, z)));

    expect(published).toHaveLength(1);
    expect(useDICOMStore().volumeInfo[published[0].dataID].NumberOfSlices).toBe(
      2
    );
    expect(warnings).toEqual([]);
  });

  it('names the SOP Instance UID a copy with other metadata reuses, and keeps the first', () => {
    const { created, createImage } = imageFactory();
    const { warnings, warn } = recordWarnings();
    const store = useDICOMStore();
    const original = sliceFor({ sop: 'a', z: 0 });
    store.importInstances([original], { createImage, warn });

    store.importInstances(
      [sliceFor({ sop: 'a', z: 1 }), sliceFor({ sop: 'a', z: 2 })],
      { createImage, warn }
    );

    expect(warnings).toEqual([
      [
        'DICOM instances share an identifier',
        expect.stringContaining('reuse SOP Instance UID(s): a.'),
      ],
    ]);
    expect(created[0].getInstances()).toEqual([original]);
  });

  it('reports as supplied the identical copy a batch brings after a conflicting one', () => {
    const { createImage } = imageFactory();
    const store = useDICOMStore();
    const id = onlyId(
      store.importInstances([sliceFor({ sop: 'a', z: 0 })], { createImage })
    );
    const identical = sliceFor({ sop: 'a', z: 0 });

    const result = store.importInstances(
      [sliceFor({ sop: 'a', z: 1 }), identical],
      { createImage, warn: () => {} }
    );

    expect(result.supplied[id]).toHaveLength(1);
    expect(result.supplied[id][0]).toBe(identical);
  });

  it('names a file without a SOP Instance UID that now holds another image, and keeps the first', () => {
    const { created, createImage } = imageFactory();
    const { warnings, warn } = recordWarnings();
    const store = useDICOMStore();
    const read = (z: number) => ({
      ...sliceFor({
        sop: '',
        z,
        source: fromBlob(new Blob([`${z}`]), { name: 'slice.dcm' }),
      }),
      key: 'uri:https://example.test/slice.dcm',
    });
    const first = read(0);
    store.importInstances([first], { createImage, warn });

    store.importInstances([read(1)], { createImage, warn });

    expect(warnings).toEqual([
      [
        'A DICOM file changed since it was first read',
        'slice.dcm now holds a different image than when it was first read. ' +
          'The first copy was kept.',
      ],
    ]);
    expect(created[0].getInstances()).toEqual([first]);
  });

  it('loads a failed slice of a UID-less file from the copy a later import brings', async () => {
    const { created, createImage } = imageFactory();
    const files = [0, 1].map((z) => new File([`${z}`], `${z}.dcm`));
    const load = (sources: ByteSource[]) =>
      storeImporter(
        { createImage },
        { publish: false }
      )(files.map((file, z) => sopLessFileSlice(file, z, sources[z])));
    const [{ dataID }] = load([
      fromBlob(new Blob(['0'])),
      unreadableSource,
    ]).loadables;
    await untilLoaded(dataID);
    expect(sliceValues(created[0])).toEqual([1, 0]);

    const reads: string[] = [];
    load(files.map((file, z) => recording(fromBlob(file), `copy-${z}`, reads)));
    await untilLoaded(dataID);

    expect(created).toHaveLength(1);
    expect(sliceValues(created[0])).toEqual([1, 2]);
    expect(reads).toEqual(['copy-1']);
  });

  it('loads a slice that failed from the copy a later import brings', async () => {
    const { id, created, createImage } = await loadedPair(unreadableSource);
    expect(sliceValues(created[0])).toEqual([1, 0]);

    const { copies, reads } = copiesOf(['a', 'b']);
    const result = useDICOMStore().importInstances(copies, { createImage });
    await untilLoaded(id);

    expect(created).toHaveLength(1);
    expect(sliceValues(created[0])).toEqual([1, 2]);
    // The slice that loaded is kept, not read again from its copy.
    expect(reads).toEqual(['b']);
    expect(result.volumes[id][1]).toBe(copies[1]);
  });

  it('keeps the buffer of a volume whose failed slice a later import resupplies', async () => {
    const { id, image, createImage } = await loadedPair(unreadableSource);
    const { data } = image.getVolume()!;

    useDICOMStore().importInstances([sliceFor({ sop: 'b', z: 1 })], {
      createImage,
    });
    await untilLoaded(id);

    expect(image.getVolume()!.data).toBe(data);
    expect(sliceValues(image)).toEqual([1, 2]);
  });

  it('keeps a load waiter pending while a re-import restarts a volume that failed a slice', async () => {
    const { held, decode } = holding('c');
    const { created, createImage } = imageFactory(decode);
    const store = useDICOMStore();
    const id = onlyId(
      store.importInstances(
        [
          sliceFor({ sop: 'a', z: 0, source: unreadableSource }),
          sliceFor({ sop: 'b', z: 1 }),
          sliceFor({ sop: 'c', z: 2 }),
        ],
        { createImage }
      )
    );
    await vi.waitUntil(() => created[0].missingSlices === 1);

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
      store.importInstances([segmentationFor(unreadableSource)], {
        createImage,
      })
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
    const id = onlyId(
      store.importInstances([{ ...clip, source: unreadableSource }])
    );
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
    const { id, created, createImage } = await loadedPair();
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
    const { createImage } = await loadedPair();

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
