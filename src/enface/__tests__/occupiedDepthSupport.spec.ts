import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { markRaw } from 'vue';
import { useImageCacheStore } from '@/src/store/image-cache';
import { getOccupiedDepthSupport } from '@/src/enface/occupiedDepthSupport';
import {
  createOCTFixture,
  loadOCT,
  octImage,
  volumeOf,
} from '@/tests/unit/octFixture';
import { reversedFramePlanes } from '@/tests/fixtures/oct/dicom';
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
    const { image } = octImage();
    emptyImage = image;
    useImageCacheStore().imageById.pending = markRaw(image);
    expect(getOccupiedDepthSupport('pending')).toEqual({
      reason: null,
      calibratedAxes: undefined,
    });
  });

  it('judges support once loading completes', async () => {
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
  });

  it('calibrates B-scans stored against the image normal', async () => {
    const id = await loadOCT(pendingReads, undefined, {
      framePlanes: reversedFramePlanes,
    });
    expect(getOccupiedDepthSupport(id)).toEqual({
      reason: null,
      calibratedAxes: [true, true, true],
    });
  });

  it('keeps squared skewed cosines out of physical measurement', async () => {
    const id = await loadOCT(pendingReads, undefined, {
      prepare: (dataset) =>
        setDicomTag(
          dataset,
          Tags.ImageOrientationPatient,
          '1\\0\\0\\0.5\\1\\0'
        ),
    });
    expect(getOccupiedDepthSupport(id).reason).toMatch(/skewed/);
  });

  it.each([
    { regionCount: 1, calibrated: true },
    { regionCount: 2, calibrated: false },
  ])(
    'calibrates ultrasound with $regionCount regions without PixelSpacing: $calibrated',
    async ({ regionCount, calibrated }) => {
      const region = datasetFromTags([
        [Tags.PhysicalUnitsXDirection, '3'],
        [Tags.PhysicalUnitsYDirection, '3'],
        [Tags.PhysicalDeltaX, '0.002'],
        [Tags.PhysicalDeltaY, '0.00104'],
      ]);
      const id = await loadOCT(pendingReads, undefined, {
        prepare: (dataset) => {
          removeDicomTag(dataset, Tags.PixelSpacing);
          setDicomTag(dataset, Tags.Modality, 'US');
          setDicomSequence(
            dataset,
            Tags.SequenceOfUltrasoundRegions,
            Array.from({ length: regionCount }, () => region)
          );
        },
      });
      const data = useImageCacheStore().getVtkImageData(id)!;
      expect(data.getSpacing()[1]).toBeCloseTo(0.0104, 7);
      expect(getOccupiedDepthSupport(id).calibratedAxes).toEqual([
        calibrated,
        calibrated,
        true,
      ]);
    }
  );
});
