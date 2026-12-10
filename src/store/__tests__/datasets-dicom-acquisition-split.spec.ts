import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { until } from '@vueuse/core';

import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import type { WholeInstanceDecode } from '@/tests/dicomVolumeFixtures';
import { untilLoaded } from '@/src/composables/untilLoaded';
import { messageTitles } from '@/src/components/__tests__/messageDisplay';
import {
  getDisplayName,
  useDICOMStore,
  type ImportInstancesResult,
} from '@/src/store/datasets-dicom';
import {
  acquisition,
  imageFactory,
  instanceNumberDecoder,
  membersOf,
  OTHER_SERIES_UID,
  recordWarnings,
  SERIES_UID,
  sliceFor,
  sopOf,
} from '@/src/store/__tests__/dicomImportFixtures';

// Two passes interleaved along the same stretch of the slice axis.
const acquisitionOne = () => acquisition('1', [0, 2.5, 5]);
const acquisitionTwo = () => acquisition('2', [0.75, 3.25, 5.75]);
const tagged = (sop: string, z: number, number: string) =>
  sliceFor({ sop, z, tags: { [Tags.AcquisitionNumber]: number } });

const volumeIds = (result: ImportInstancesResult) =>
  Object.keys(result.volumes).sort();

const labelsOf = (store: ReturnType<typeof useDICOMStore>) =>
  Object.values(store.volumeInfo)
    .map((info) => info.splitLabel)
    .sort();

describe('DICOM store acquisition split across imports', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('loads one series holding two overlapping passes as two labeled volumes', () => {
    const { createImage } = imageFactory();
    const { warnings, warn } = recordWarnings();
    const store = useDICOMStore();

    const result = store.importInstances(
      [...acquisitionOne(), ...acquisitionTwo()],
      { createImage, warn }
    );

    expect(volumeIds(result)).toHaveLength(2);
    expect(labelsOf(store)).toEqual(['acquisition 1', 'acquisition 2']);
    Object.values(store.volumeInfo).forEach((info) => {
      expect(info.NumberOfSlices).toBe(3);
      expect(info.SeriesDescription).toBe('Imported series');
      expect(getDisplayName(info)).toBe(`Imported series (${info.splitLabel})`);
    });
    expect(warnings).toEqual([]);
  });

  it('splits a series imported one acquisition at a time, keeping the first id', () => {
    const { created, createImage } = imageFactory();
    const store = useDICOMStore();
    const first = acquisitionOne();

    const initial = store.importInstances(first, { createImage });
    const [firstId] = volumeIds(initial);
    expect(store.volumeInfo[firstId].splitLabel).toBeUndefined();

    const second = store.importInstances(acquisitionTwo(), {
      createImage,
    });

    // The pass already on screen keeps its id and gains its label; the new
    // pass gets a fresh id.
    expect(volumeIds(second)).toContain(firstId);
    expect(volumeIds(second)).toHaveLength(2);
    expect(store.volumeInfo[firstId].splitLabel).toBe('acquisition 1');
    expect(labelsOf(store)).toEqual(['acquisition 1', 'acquisition 2']);
    // The first image was not rebuilt, only left holding its own pass.
    expect(created).toHaveLength(2);
    expect(created[0].getInstances()).toEqual(first);
    expect(membersOf(created[1])).toEqual(['acq2-0', 'acq2-1', 'acq2-2']);
  });

  it("does not report a kept volume's failed slice again when a sibling acquisition arrives", async () => {
    const corrupt: WholeInstanceDecode = async (request, signal) => {
      if (sopOf(request.instance) === 'acq1-1')
        throw new Error('corrupt frame');
      return instanceNumberDecoder(request, signal);
    };
    const { created, createImage } = imageFactory(corrupt);
    const store = useDICOMStore();
    const [firstId] = volumeIds(
      store.importInstances(acquisitionOne(), { createImage })
    );
    await untilLoaded(firstId);

    store.importInstances(acquisitionTwo(), { createImage });
    // A restarted load reports its failure before it stops loading.
    await until(created[0].loading).toBe(false);

    expect(messageTitles()).toEqual(['Error loading Imported series']);
  });

  it('keeps an established split when a later slice lacks the discriminator', () => {
    const { createImage } = imageFactory();
    const store = useDICOMStore();

    store.importInstances([...acquisitionOne(), ...acquisitionTwo()], {
      createImage,
    });
    const untagged = sliceFor({ sop: 'untagged', z: 1.5 });
    store.importInstances([untagged], { createImage });

    // The slice no axis can place forms its own volume; the two passes stay.
    expect(labelsOf(store)).toEqual([
      'acquisition 1',
      'acquisition 2',
      'acquisition unknown',
    ]);
  });

  it('keeps a pass on its own axes when a sibling pass outnumbers it', () => {
    const { created, createImage } = imageFactory();
    const store = useDICOMStore();
    // Within the orientation tolerance, so the passes share one bucket.
    const tilted = '1\\0\\0\\0\\0.99995\\0.0099998';
    store.importInstances(
      [...acquisition('1', [0, 2]), ...acquisition('2', [0.5, 2.5], tilted)],
      { createImage }
    );
    expect(created).toHaveLength(2);
    const passOf = (sop: string) =>
      created.find((image) => membersOf(image).includes(sop))!;
    const directionOf = (sop: string) =>
      Array.from(passOf(sop).getVtkImageData().getDirection());
    const passOne = passOf('acq1-0').getVtkImageData();

    store.importInstances(
      [
        sliceFor({
          sop: 'acq2-late',
          z: 4.5,
          orientation: tilted,
          tags: { [Tags.AcquisitionNumber]: '2' },
        }),
      ],
      { createImage }
    );

    expect(created).toHaveLength(2);
    expect(passOf('acq1-0').getVtkImageData()).toBe(passOne);
    expect(directionOf('acq1-0')).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    expect(membersOf(passOf('acq2-late'))).toEqual([
      'acq2-0',
      'acq2-1',
      'acq2-late',
    ]);
    expect(directionOf('acq2-late')[4]).toBeCloseTo(0.99995, 6);
    expect(directionOf('acq2-late')[5]).toBeCloseTo(0.0099998, 6);
  });

  it('warns once per volume whose repeated positions no tag separates', () => {
    const { createImage } = imageFactory();
    const { warnings, warn } = recordWarnings();
    const store = useDICOMStore();
    const doubled = () =>
      [0, 2.5, 2.5, 5].map((z, i) =>
        sliceFor({
          sop: `dup-${i}`,
          z,
          tags: { [Tags.AcquisitionNumber]: '1' },
        })
      );

    store.importInstances(doubled(), { createImage, warn });
    // Dropping the same folder again changes nothing worth repeating.
    store.importInstances(doubled(), { createImage, warn });

    expect(warnings).toEqual([
      [
        expect.stringMatching(/did not load as one sound volume/),
        expect.stringMatching(/^Imported series holds repeated/),
      ],
    ]);
  });

  it('warns about each unsound volume, however alike their names', () => {
    const { createImage } = imageFactory();
    const { warnings, warn } = recordWarnings();
    const doubled = (series: string) =>
      [0, 2.5, 2.5, 5].map((z, i) =>
        sliceFor({ sop: `${series}-${i}`, series, z })
      );

    useDICOMStore().importInstances(doubled(SERIES_UID), { createImage, warn });
    useDICOMStore().importInstances(doubled(OTHER_SERIES_UID), {
      createImage,
      warn,
    });

    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toEqual(warnings[1]);
  });

  it('names a positionless volume once a later import of its series places others', () => {
    const { createImage } = imageFactory();
    const store = useDICOMStore();
    const unplaced = sliceFor({
      sop: 'unplaced',
      tags: { [Tags.ImagePositionPatient]: '' },
    });

    store.importInstances([unplaced], { createImage });
    expect(labelsOf(store)).toEqual([undefined]);

    store.importInstances(acquisitionOne(), { createImage });

    expect(labelsOf(store)).toEqual(['position unknown', undefined]);
  });

  it('keeps a loaded volume whole when a later import would regroup it', () => {
    const { created, createImage } = imageFactory();
    const store = useDICOMStore();
    // Two slices of two passes load as one volume; the second batch completes
    // both passes, which a fresh plan would separate.
    const first = [tagged('a', 0, '1'), tagged('b', 2, '2')];
    const second = [tagged('c', 2, '1'), tagged('d', 0, '2')];

    store.importInstances(first, { createImage });
    store.importInstances(second, { createImage });

    expect(created.map(membersOf)).toEqual([
      ['a', 'b'],
      ['d', 'c'],
    ]);
  });

  it('plans each import with the earlier ones when every action call gets its own proxy', () => {
    const { created, createImage } = imageFactory();
    const store = useDICOMStore();
    // Pinia's development build runs each options-store action with a new
    // proxy of the store as `this`.
    const importThroughProxy = (
      instances: Parameters<typeof store.importInstances>[0]
    ) =>
      store.importInstances.call(new Proxy(store, {}), instances, {
        createImage,
      });

    importThroughProxy([tagged('a', 0, '1'), tagged('b', 2, '2')]);
    importThroughProxy([tagged('c', 2, '1'), tagged('d', 0, '2')]);

    expect(created.map(membersOf)).toEqual([
      ['a', 'b'],
      ['d', 'c'],
    ]);
  });

  it('tells the user once that later files separate the slices a kept volume holds', () => {
    const { createImage } = imageFactory();
    const { warnings, warn } = recordWarnings();
    const store = useDICOMStore();

    const later = () => [tagged('c', 2, '1'), tagged('d', 0, '2')];

    store.importInstances([tagged('a', 0, '1'), tagged('b', 2, '2')], {
      createImage,
      warn,
    });
    store.importInstances(later(), { createImage, warn });
    // Dropping the same files again changes nothing worth repeating.
    store.importInstances(later(), { createImage, warn });

    expect(warnings).toEqual([
      [
        expect.stringMatching(/did not load as one sound volume/),
        expect.stringMatching(
          /^Imported series holds slices that later files of its series separate/
        ),
      ],
    ]);
  });
});
