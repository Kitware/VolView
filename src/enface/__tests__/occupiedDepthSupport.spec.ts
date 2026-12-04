import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { markRaw } from 'vue';
import { useImageCacheStore } from '@/src/store/image-cache';
import { getOccupiedDepthSupport } from '@/src/enface/occupiedDepthSupport';
import { createOCTFixture, volumeOf } from '@/tests/unit/octFixture';
import { cleanupCachedImages } from '@/tests/unit/imageCacheCleanup';
import { untilLoaded } from '@/src/composables/untilLoaded';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { datasetFromTags } from '@/tests/dicomDataset';
import {
  removeDicomTag,
  setDicomSequence,
  setDicomTag,
} from './dicomMetadataFixture';

describe('occupied-depth support for loaded volumes', () => {
  const pendingReads: (() => void)[] = [];
  let emptyImage: { dispose: () => void } | undefined;

  beforeEach(() => setActivePinia(createPinia()));
  afterEach(async () => {
    await cleanupCachedImages(pendingReads);
    emptyImage?.dispose();
    emptyImage = undefined;
  });

  it('reports no measurement blocker while a cached DICOM image has no volume yet', async () => {
    const { image } = await createOCTFixture();
    emptyImage = image;
    useImageCacheStore().imageById.pending = markRaw(image);
    expect(getOccupiedDepthSupport('pending')).toEqual({
      reason: null,
      calibratedAxes: undefined,
    });
  });

  it('judges support once loading completes, against the loaded grid', async () => {
    const fixture = await createOCTFixture({ deferDecode: true });
    pendingReads.push(fixture.releaseDecode);
    fixture.image.setVolume(volumeOf([fixture.instance]));
    const id = useImageCacheStore().addProgressiveImage(fixture.image);
    expect(getOccupiedDepthSupport(id).calibratedAxes).toBeUndefined();
    fixture.releaseDecode();
    await untilLoaded(id);
    expect(getOccupiedDepthSupport(id)).toEqual({
      reason: null,
      calibratedAxes: [true, true, true],
    });
    fixture.image.getVtkImageData().setSpacing([1, 1, 1]);
    expect(getOccupiedDepthSupport(id).calibratedAxes).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('calibrates B-scans stored against the image normal', async () => {
    const slow = 0.1875;
    const fixture = await createOCTFixture({
      framePlanes: (z) => ({
        position: `0\\0\\${((31 - z) * slow).toFixed(4)}`,
        orientation: '1\\0\\0\\0\\1\\0',
      }),
    });
    fixture.image.setVolume(volumeOf([fixture.instance]));
    const id = useImageCacheStore().addProgressiveImage(fixture.image);
    await untilLoaded(id);
    expect(getOccupiedDepthSupport(id)).toEqual({
      reason: null,
      calibratedAxes: [true, true, true],
    });
  });

  it('keeps squared skewed cosines out of physical measurement', async () => {
    const fixture = await createOCTFixture();
    setDicomTag(
      fixture.instance.dataset,
      Tags.ImageOrientationPatient,
      '1\\0\\0\\0.5\\1\\0'
    );
    fixture.image.setVolume(volumeOf([fixture.instance]));
    const id = useImageCacheStore().addProgressiveImage(fixture.image);
    await untilLoaded(id);
    expect(getOccupiedDepthSupport(id).reason).toMatch(/skewed/);
  });

  it.each([
    { regionCount: 1, calibrated: true },
    { regionCount: 2, calibrated: false },
  ])(
    'calibrates ultrasound with $regionCount regions without PixelSpacing: $calibrated',
    async ({ regionCount, calibrated }) => {
      const fixture = await createOCTFixture();
      const { dataset } = fixture.instance;
      removeDicomTag(dataset, Tags.PixelSpacing);
      setDicomTag(dataset, Tags.Modality, 'US');
      const region = datasetFromTags([
        [Tags.PhysicalUnitsXDirection, '3'],
        [Tags.PhysicalUnitsYDirection, '3'],
        [Tags.PhysicalDeltaX, '0.002'],
        [Tags.PhysicalDeltaY, '0.00104'],
      ]);
      setDicomSequence(
        dataset,
        Tags.SequenceOfUltrasoundRegions,
        Array.from({ length: regionCount }, () => region)
      );
      fixture.image.setVolume(volumeOf([fixture.instance]));
      const id = useImageCacheStore().addProgressiveImage(fixture.image);
      await untilLoaded(id);
      expect(fixture.image.getVtkImageData().getSpacing()[1]).toBeCloseTo(
        0.0104,
        7
      );
      expect(getOccupiedDepthSupport(id).calibratedAxes).toEqual([
        calibrated,
        calibrated,
        true,
      ]);
    }
  );
});
