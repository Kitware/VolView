import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { computed, markRaw, nextTick } from 'vue';
import DicomVolumeImage from '@/src/core/streaming/dicomVolumeImage';
import { useImageCacheStore } from '@/src/store/image-cache';
import { getEnFaceUnavailableReason } from '@/src/enface/availability';
import {
  createOCTFixture,
  readFixtureInstance,
  volumeOf,
} from '@/tests/unit/octFixture';
import { cleanupCachedImages } from '@/tests/unit/imageCacheCleanup';
import { untilLoaded } from '@/src/composables/untilLoaded';
import vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import vtkDataArray from '@kitware/vtk.js/Common/Core/DataArray';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { setDicomTag } from './dicomMetadataFixture';
import reference from '@/tests/fixtures/oct/reference.json';
import {
  createSyntheticOCT,
  element,
  enhancedFile,
  syntheticScalars,
} from '@/tests/fixtures/oct/dicom';
import { instanceFor } from '@/tests/dicomDataset';
import {
  CONCATENATION_UID,
  enhanced,
  groups,
  sequence,
  tags,
} from '@/src/dicom/core/volume/__tests__/enhancedFixture';

const [, , SLOW] = reference.spacing;
const SHARED_ORIENTATION = '52009229.00209116.00200037';
const LAST_POSITION = '52009230[-1].00209113.00200032';
const SKEWED = '1\\0\\0\\0.5\\1\\0';
const OPT = element('00080060', 'CS', 'OPT');
const along = (z: number) => `0\\0\\${z}`;

// One unpositioned B-scan instance written as two Concatenation parts.
const concatenatedOCT = (measures: Record<string, string>) =>
  [0, 2].map((offset, part) =>
    instanceFor(
      enhanced(
        groups([sequence('00289110', [tags(measures)])]),
        [groups([]), groups([])],
        {
          '00080016': '1.2.840.10008.5.1.4.1.1.77.1.5.4',
          '00080060': 'OPT',
          '00080018': `${CONCATENATION_UID}.${part + 1}`,
          '00209161': CONCATENATION_UID,
          '00209162': String(part + 1),
          '00209228': String(offset),
        }
      )
    )
  );

// Two B-scans with no Plane Position, as some devices write them.
const unpositioned = (
  options: Parameters<typeof createSyntheticOCT>[0] = {}
) => ({
  frameCount: 2,
  scalars: syntheticScalars().subarray(0, 2 * 128 * 222),
  ...options,
  omit: [
    '00200032',
    '52009230[0].00209113',
    '52009230[1].00209113',
    ...(options.omit ?? []),
  ],
});

describe('OCT view availability', () => {
  let emptyImage: DicomVolumeImage | undefined;
  const decodeReleases: (() => void)[] = [];

  beforeEach(() => setActivePinia(createPinia()));
  afterEach(async () => {
    await cleanupCachedImages(decodeReleases);
    emptyImage?.dispose();
    emptyImage = undefined;
  });

  it('keeps the view disabled while a cached DICOM image has no volume yet', async () => {
    emptyImage = (await createOCTFixture()).image;
    useImageCacheStore().imageById.pending = markRaw(emptyImage);
    expect(getEnFaceUnavailableReason('pending')).toMatch(/volume/);
  });

  it('gives a visible disabled reason for missing or deleted image references', () => {
    expect(getEnFaceUnavailableReason(null)).not.toBeNull();
    expect(getEnFaceUnavailableReason('deleted')).toMatch(/volume/);
  });

  it('reacts to allocation and complete pixel loading after starting empty', async () => {
    const fixture = await createOCTFixture({ deferDecode: true });
    decodeReleases.push(fixture.releaseDecode);
    useImageCacheStore().addProgressiveImage(fixture.image, { id: 'pending' });
    const reason = computed(() => getEnFaceUnavailableReason('pending'));
    expect(reason.value).not.toBeNull();
    fixture.image.setVolume(volumeOf([fixture.instance]));
    await nextTick();
    expect(reason.value).toMatch(/complete volume/);
    fixture.image.startLoad();
    fixture.releaseDecode();
    await untilLoaded('pending');
    await nextTick();
    expect(reason.value).toBeNull();
    expect(fixture.image.getVtkImageData().getDimensions()).toEqual([
      128, 222, 32,
    ]);
    expect(
      fixture.image.getVtkImageData().getPointData().getScalars().getData()
    ).toHaveLength(128 * 222 * 32);
  });
  it.each([
    { dimensions: [1, 2, 2], components: 1, reason: /three-dimensional/ },
    { dimensions: [2, 2, 2], components: 3, reason: /grayscale/ },
  ])(
    'keeps incompatible generic grids disabled: %j',
    ({ dimensions, components, reason }) => {
      const data = vtkImageData.newInstance();
      data.setDimensions(dimensions);
      data.getPointData().setScalars(
        vtkDataArray.newInstance({
          numberOfComponents: components,
          values: new Uint8Array(
            dimensions.reduce((count, n) => count * n, components)
          ),
        })
      );
      const id = useImageCacheStore().addVTKImageData(data, 'generic.nrrd');
      expect(getEnFaceUnavailableReason(id)).toMatch(reason);
    }
  );

  it('uses the loaded geometry for an explicitly chosen signed generic grid', () => {
    const data = vtkImageData.newInstance();
    data.setDimensions([2, 2, 2]);
    data.setSpacing([-0.03, 0.01, 0.2]);
    data
      .getPointData()
      .setScalars(vtkDataArray.newInstance({ values: new Uint8Array(8) }));
    const id = useImageCacheStore().addVTKImageData(data, 'signed.vti');
    expect(getEnFaceUnavailableReason(id)).toBeNull();
    expect(data.getSpacing()).toEqual([-0.03, 0.01, 0.2]);
  });

  it.each(['CT', 'MR', 'PT'] as const)(
    'allows a complete skewed grayscale DICOM volume with modality %s',
    async (modality) => {
      const fixture = await createOCTFixture({
        set: { [SHARED_ORIENTATION]: SKEWED },
      });
      const sop = {
        CT: '1.2.840.10008.5.1.4.1.1.2',
        MR: '1.2.840.10008.5.1.4.1.1.4',
        PT: '1.2.840.10008.5.1.4.1.1.128',
      }[modality];
      setDicomTag(fixture.instance.dataset, Tags.Modality, modality);
      setDicomTag(fixture.instance.dataset, Tags.SOPClassUID, sop);
      fixture.image.setVolume(volumeOf([fixture.instance]));
      const id = useImageCacheStore().addProgressiveImage(fixture.image);
      await untilLoaded(id);
      expect(getEnFaceUnavailableReason(id)).toBeNull();
    }
  );

  it.each(['radial', 'nonvolumetric'])(
    'does not bypass declared OCT geometry guards: %s',
    async (kind) => {
      const fixture = await createOCTFixture({
        scanPattern: kind === 'radial' ? '128281' : undefined,
      });
      if (kind === 'nonvolumetric')
        setDicomTag(
          fixture.instance.dataset,
          Tags.OphthalmicVolumetricPropertiesFlag,
          'NO'
        );
      fixture.image.setVolume(volumeOf([fixture.instance]));
      useImageCacheStore().addProgressiveImage(fixture.image, {
        id: 'guarded',
      });
      await untilLoaded('guarded');
      expect(getEnFaceUnavailableReason('guarded')).toMatch(
        kind === 'radial' ? /reconstruction/ : /unsuitable/
      );
    }
  );

  it.each<{ name: string } & Parameters<typeof createOCTFixture>[0]>([
    {
      name: 'frames stored against the image normal',
      framePlanes: (z: number) => ({
        position: along(Number(((31 - z) * SLOW).toFixed(4))),
        orientation: '1\\0\\0\\0\\1\\0',
      }),
    },
    {
      name: 'nonunit direction cosines',
      set: { [SHARED_ORIENTATION]: '2\\0\\0\\0\\.5\\0' },
    },
    {
      name: 'cosines a thousandth off square',
      set: { [SHARED_ORIENTATION]: '1\\0\\0\\0.001\\1\\0' },
    },
    {
      name: 'positions within the planner spacing tolerance',
      set: { [LAST_POSITION]: along(31 * SLOW + 0.001) },
    },
    {
      name: 'unpositioned B-scans that declare their spacing',
      ...unpositioned(),
    },
    {
      name: 'unpositioned B-scans without an orientation',
      ...unpositioned({ omit: ['00200037', '52009229.00209116'] }),
    },
    {
      name: 'a Pixel Spacing axis missing',
      set: {
        '00280030': '0.0104\\0',
        '52009229.00289110.00280030': '0.0104\\0',
      },
    },
  ])('projects an OCT with $name', async ({ name, ...options }) => {
    const fixture = await createOCTFixture(options);
    fixture.image.setVolume(volumeOf([fixture.instance]));
    const id = useImageCacheStore().addProgressiveImage(fixture.image, {
      id: name,
    });
    await untilLoaded(id);
    expect(getEnFaceUnavailableReason(id)).toBeNull();
  });

  it('places frames stored against the image normal on a flipped slice axis', async () => {
    const fixture = await createOCTFixture({
      framePlanes: (z) => ({
        position: along(Number(((31 - z) * SLOW).toFixed(4))),
        orientation: '1\\0\\0\\0\\1\\0',
      }),
    });
    const volume = volumeOf([fixture.instance]);
    expect(volume.direction[8]).toBe(-1);
    expect(volume.origin[2]).toBeCloseTo(31 * SLOW, 4);
    expect(volume.spacing[2]).toBeCloseTo(SLOW, 4);
  });

  it.each([
    [
      'squared skewed cosines',
      { set: { [SHARED_ORIENTATION]: SKEWED } },
      /skewed/,
    ],
    [
      'uneven B-scan positions',
      { set: { [LAST_POSITION]: along(31 * SLOW + 0.05) } },
      /evenly spaced/,
    ],
    [
      'a B-scan shifted within its plane',
      { set: { '52009230[1].00209113.00200032': `1\\0\\${SLOW}` } },
      /evenly spaced/,
    ],
    [
      'unpositioned B-scans with only a slice thickness',
      unpositioned({ omit: ['52009229.00289110.00180088', '00180088'] }),
      /slice spacing/,
    ],
    [
      'a single B-scan without slice spacing',
      {
        frameCount: 1,
        scalars: syntheticScalars().subarray(0, 128 * 222),
        omit: ['52009229.00289110.00180088', '00180088'],
      },
      /three-dimensional/,
    ],
  ])('rejects an OCT with %s', async (name, options, reason) => {
    const fixture = await createOCTFixture(options);
    fixture.image.setVolume(volumeOf([fixture.instance]));
    useImageCacheStore().addProgressiveImage(fixture.image, { id: name });
    await untilLoaded(name);
    expect(getEnFaceUnavailableReason(name)).toMatch(reason);
  });

  it.each([
    [
      'without slice spacing',
      { '00280030': '0.0039\\0.011', '00180050': '0.047' },
      /slice spacing/,
    ],
    [
      'with slice spacing',
      { '00280030': '0.0039\\0.011', '00180088': '0.047' },
      /complete volume/,
    ],
  ])(
    'judges concatenated B-scans %s as one instance',
    async (name, measures, reason) => {
      const image = (await createOCTFixture()).image;
      image.setVolume(volumeOf(concatenatedOCT(measures)));
      useImageCacheStore().addProgressiveImage(image, { id: name });
      expect(getEnFaceUnavailableReason(name)).toMatch(reason);
    }
  );

  it.each([
    ['repeated B-scans', [{ position: '0\\0\\0' }, { position: '0\\0\\0' }]],
    ['a B-scan without a position', [{ position: '0\\0\\0' }, {}]],
    [
      'nonparallel B-scans',
      [
        { position: '0\\0\\0' },
        { position: '0\\0\\0.2', orientation: '0\\1\\0\\1\\0\\0' },
      ],
    ],
    [
      'B-scans with different pixel spacing',
      [
        { position: '0\\0\\0' },
        { position: '0\\0\\0.2', spacing: '0.02\\0.02' },
      ],
    ],
  ])('rejects enhanced frames with %s', async (name, frames) => {
    const image = (await createOCTFixture()).image;
    const instance = await readFixtureInstance(enhancedFile(frames));
    image.setVolume(volumeOf([instance]));
    useImageCacheStore().addProgressiveImage(image, { id: name });
    expect(getEnFaceUnavailableReason(name)).toMatch(/evenly spaced/);
  });

  it('rejects separate B-scan files with squared skewed cosines', async () => {
    const image = (await createOCTFixture()).image;
    const instances = await Promise.all(
      [1, 2, 3].map((number) =>
        readFixtureInstance(
          new Blob([
            Uint8Array.from(
              createSyntheticOCT({
                frameCount: 1,
                scalars: syntheticScalars().subarray(0, 128 * 222),
                set: {
                  '00020003': `1.2.826.0.1.3680043.10.999.1.3.${number}`,
                  '00080018': `1.2.826.0.1.3680043.10.999.1.3.${number}`,
                  '00200013': String(number),
                  [SHARED_ORIENTATION]: SKEWED,
                  '52009230[0].00209113.00200032': along(number * SLOW),
                },
              })
            ),
          ])
        )
      )
    );
    image.setVolume(volumeOf(instances));
    useImageCacheStore().addProgressiveImage(image, { id: 'separate' });
    expect(getEnFaceUnavailableReason('separate')).toMatch(/skewed/);
  });

  it('rejects unpositioned B-scans whose declared spacings differ', async () => {
    const image = (await createOCTFixture()).image;
    const instance = await readFixtureInstance(
      enhancedFile([{ slowSpacing: '0.2' }, { slowSpacing: '0.3' }], [OPT])
    );
    image.setVolume(volumeOf([instance]));
    useImageCacheStore().addProgressiveImage(image, { id: 'slow' });
    expect(getEnFaceUnavailableReason('slow')).toMatch(/slice spacing/);
  });
});
