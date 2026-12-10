import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { createApp } from 'vue';
import { CorePiniaProviderPlugin } from '@/src/core/provider';
import { useImageCacheStore } from '@/src/store/image-cache';
import { windowingUnavailableReason } from '@/src/store/view-configs/windowing';
import { markCine } from '@/src/core/cine/__tests__/cineFixtures';
import { cleanupCachedImages } from '@/tests/unit/imageCacheCleanup';
import { makeImage } from '@/src/segmentation/__tests__/segmentMaskFixtures';

beforeEach(() => {
  const pinia = createPinia().use(CorePiniaProviderPlugin());
  createApp({}).use(pinia);
  setActivePinia(pinia);
});
afterEach(() => cleanupCachedImages([]));

function addImage(id: string, numberOfComponents: number) {
  return useImageCacheStore().addVTKImageData(
    makeImage({ dimensions: [2, 2, 1], components: numberOfComponents }),
    id,
    { id }
  );
}

describe('windowingUnavailableReason', () => {
  it('windows single- and two-component images', () => {
    expect(windowingUnavailableReason(addImage('gray', 1))).toBe('');
    expect(windowingUnavailableReason(addImage('gray-alpha', 2))).toBe('');
  });

  it.each([3, 4])('leaves a %i-component image its own colors', (count) => {
    expect(windowingUnavailableReason(addImage('color', count))).toMatch(
      /original colors/
    );
  });

  it('says why a missing, loading or clip image cannot be windowed', () => {
    expect(windowingUnavailableReason(undefined)).toMatch(/Load an image/);
    expect(windowingUnavailableReason('absent')).toMatch(/finish loading/);
    markCine(addImage('clip', 3));
    expect(windowingUnavailableReason('clip')).toMatch(/display-encoded/);
  });
});
