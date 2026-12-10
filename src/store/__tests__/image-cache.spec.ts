import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { nextTick } from 'vue';
import vtkDataArray from '@kitware/vtk.js/Common/Core/DataArray';
import vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';

import { useImageCacheStore } from '@/src/store/image-cache';
import {
  LoadedVtkImage,
  type ProgressiveImage,
  type ProgressiveImageEvents,
} from '@/src/core/progressiveImage';
import { getEnFaceUnavailableReason } from '@/src/enface/availability';
import mitt from 'mitt';

const seatImage = () => {
  const data = vtkImageData.newInstance();
  data.setDimensions(2, 2, 2);
  data.getPointData().setScalars(
    vtkDataArray.newInstance({
      name: 'scalars',
      numberOfComponents: 1,
      values: new Uint8Array(8),
    })
  );
  const store = useImageCacheStore();
  store.addVTKImageData(data, 'CT', { id: 'img-1' });
  return store;
};

describe('image cache lifecycle', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('treats an image whose VTK data is unavailable as absent', () => {
    const store = seatImage();
    vi.spyOn(store.imageById['img-1'], 'getVtkImageData').mockReturnValue(
      undefined as never
    );

    expect(store.getVtkImageData('img-1')).toBeNull();
  });

  it('treats a disposed image still in the cache as absent', () => {
    const store = seatImage();
    // vtk.js delete() strips the model but keeps the closures, so the getters
    // return undefined instead of throwing.
    store.imageById['img-1'].dispose();

    expect(store.getVtkImageData('img-1')).toBeNull();
  });

  /** An image named `name` whose events the test fires. */
  const firingImage = (name: string) => {
    const data = useImageCacheStore().getVtkImageData('img-1')!;
    const image: ProgressiveImage = new LoadedVtkImage(data, name);
    const events = mitt<ProgressiveImageEvents>();
    image.addEventListener = events.on;
    image.removeEventListener = events.off;
    return { image, events };
  };

  // An image whose events the test fires, seated under 'retry'.
  const seatLoading = (reportError?: (title: string) => void) => {
    const store = seatImage();
    const { image, events } = firingImage('Retry');
    store.addProgressiveImage(image, { id: 'retry', reportError });
    return events;
  };

  it('tells the user once per load which image lost slices', () => {
    const titles: string[] = [];
    const events = seatLoading((title) => titles.push(title));

    events.emit('loading', true);
    ['slice 1', 'slice 2', 'slice 3'].forEach((slice) =>
      events.emit('error', new Error(slice))
    );
    events.emit('loading', false);
    expect(titles).toEqual(['Error loading Retry']);
    expect(useImageCacheStore().imageErrors.retry).toHaveLength(3);

    events.emit('loading', true);
    events.emit('error', new Error('slice 2'));
    expect(titles).toEqual(['Error loading Retry', 'Error loading Retry']);
  });

  it('tells the user of each distinct failure raised outside a load', () => {
    const titles: string[] = [];
    const events = seatLoading((title) => titles.push(title));

    events.emit('loading', true);
    events.emit('loading', false);
    events.emit('error', new Error('frame 40 failed to decode'));
    events.emit('error', new Error('frame 40 failed to decode'));
    events.emit('error', new Error('frame 90 could not be read'));

    expect(titles).toEqual(['Error loading Retry', 'Error loading Retry']);
    expect(useImageCacheStore().imageErrors.retry).toHaveLength(3);
  });

  it('enables En face after a failed volume finishes a successful retry', () => {
    const events = seatLoading();
    events.emit('error', new Error('decode failed'));
    expect(getEnFaceUnavailableReason('retry')).toBe(
      'The volume failed to load completely.'
    );
    events.emit('status', 'complete');
    expect(getEnFaceUnavailableReason('retry')).toBe(
      'The volume failed to load completely.'
    );
    events.emit('loading', true);
    events.emit('loading', false);
    events.emit('status', 'complete');
    expect(getEnFaceUnavailableReason('retry')).toBeNull();
  });

  it('replaces an image under its ID, letting go of the one it replaces', async () => {
    const store = seatImage();
    const titles: string[] = [];
    const reportError = (title: string) => titles.push(title);
    const previous = firingImage('Previous');
    store.addProgressiveImage(previous.image, { id: 'shown', reportError });
    const disposed = vi.spyOn(previous.image, 'dispose');
    const deleted = vi.fn();
    store.onImageDeleted(deleted);
    const next = firingImage('Next');
    const started = vi.spyOn(next.image, 'startLoad');

    store.replaceProgressiveImage(next.image, { id: 'shown', reportError });
    previous.events.emit('error', new Error('stale'));
    next.events.emit('error', new Error('fresh'));

    expect(store.imageById.shown).toBe(next.image);
    expect(store.imageIds).toEqual(['img-1', 'shown']);
    expect(started).toHaveBeenCalledOnce();
    expect(titles).toEqual(['Error loading Next']);
    expect(deleted).not.toHaveBeenCalled();
    expect(disposed).not.toHaveBeenCalled();
    await nextTick();
    expect(disposed).toHaveBeenCalledOnce();
  });
});
