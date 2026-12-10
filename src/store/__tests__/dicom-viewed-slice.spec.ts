import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { markRaw } from 'vue';
import type { LPSAxis } from '@/src/types/lps';
import { untilLoaded } from '@/src/composables/untilLoaded';
import { createDicomRuntime } from '@/src/dicom/core/runtime/createDicomRuntime';
import { useDICOMStore } from '@/src/store/datasets-dicom';
import { useDicomRuntimeStore } from '@/src/store/dicom-runtime';
import { useImageCacheStore } from '@/src/store/image-cache';
import { useViewStore } from '@/src/store/views';
import { useViewSliceStore } from '@/src/store/view-configs/slicing';
import { viewedSlice } from '@/src/store/dicom-viewed-slice';
import {
  instanceNumberDecoder,
  onlyId,
  sliceFor,
  sopOf,
} from '@/src/store/__tests__/dicomImportFixtures';
import { decodingWith } from '@/tests/dicomVolumeFixtures';
import { makeImage } from '@/src/segmentation/__tests__/segmentMaskFixtures';

/**
 * Has the app's DICOM images read and decode one slice at a time, recording
 * the slices they decode.
 */
function recordingRuntime() {
  const decoded: Array<string | undefined> = [];
  const runtime = createDicomRuntime({
    ...decodingWith((request, signal) => {
      decoded.push(sopOf(request.instance));
      return instanceNumberDecoder(request, signal);
    }),
    decodeConcurrency: 1,
  });
  onTestFinished(() => runtime.dispose());
  useDicomRuntimeStore().runtime = markRaw({ ...runtime, readConcurrency: 1 });
  return decoded;
}

function cacheStack(slices: number) {
  return useImageCacheStore().addVTKImageData(
    makeImage({ dimensions: [2, 2, slices] }),
    'stack'
  );
}

function show(dataID: string, orientation: LPSAxis, slot = 0) {
  const views = useViewStore();
  views.replaceView(views.layoutViews[slot].id, {
    name: orientation,
    type: '2D',
    dataID,
    options: { orientation },
  });
  return views.layoutViews[slot].id;
}

describe('viewedSlice', () => {
  beforeEach(() => setActivePinia(createPinia()));

  it('follows the slice a view along the acquisition axis shows', () => {
    const id = cacheStack(9);
    const viewID = show(id, 'Axial');
    useViewStore().setActiveView(viewID);

    useViewSliceStore().updateConfig(viewID, id, { min: 0, max: 8, slice: 6 });
    expect(viewedSlice(id)).toBe(6);

    useViewSliceStore().updateConfig(viewID, id, { slice: 2 });
    expect(viewedSlice(id)).toBe(2);
  });

  it('ignores views that cut across the acquisition axis', () => {
    const id = cacheStack(9);
    const viewID = show(id, 'Sagittal');
    useViewSliceStore().updateConfig(viewID, id, { min: 0, max: 1, slice: 1 });

    expect(viewedSlice(id)).toBeUndefined();
  });

  it('prefers the active view when two views show different slices', () => {
    const id = cacheStack(9);
    const [first, second] = [show(id, 'Axial', 0), show(id, 'Axial', 1)];
    const slices = useViewSliceStore();
    slices.updateConfig(first, id, { min: 0, max: 8, slice: 1 });
    slices.updateConfig(second, id, { min: 0, max: 8, slice: 7 });

    useViewStore().setActiveView(second);

    expect(viewedSlice(id)).toBe(7);
  });

  it('decodes the slice a view shows next while an imported volume loads', async () => {
    const decoded = recordingRuntime();
    const id = onlyId(
      useDICOMStore().importInstances(
        Array.from({ length: 9 }, (_, z) => sliceFor({ sop: `slice-${z}`, z }))
      )
    );
    // The import starts the load before any view shows the volume, so the
    // middle slice is already being read.
    const viewID = show(id, 'Axial');
    useViewSliceStore().updateConfig(viewID, id, { min: 0, max: 8, slice: 7 });

    await untilLoaded(id);

    expect(decoded.slice(0, 2)).toEqual(['slice-4', 'slice-7']);
  });
});
