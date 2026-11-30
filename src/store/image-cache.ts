import {
  LoadedVtkImage,
  ProgressiveImage,
  ProgressiveImageStatus,
} from '@/src/core/progressiveImage';
import { useIdStore } from '@/src/store/id';
import { useMessageStore, type ErrorOptions } from '@/src/store/messages';
import { Maybe } from '@/src/types';
import { ImageMetadata } from '@/src/types/image';
import vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import { defineStore } from 'pinia';
import { markRaw, nextTick, reactive, ref } from 'vue';

const addError = (title: string, options: ErrorOptions) => {
  useMessageStore().addError(title, options);
};

/**
 * An internal cache of progressively loadable images.
 */
export const useImageCacheStore = defineStore('image-cache', () => {
  const idStore = useIdStore();

  const imageIds = ref<string[]>([]);
  const imageById = reactive<Record<string, ProgressiveImage>>({});
  const imageStatus = reactive<Record<string, 'complete' | 'incomplete'>>({});
  const imageLoading = reactive<Record<string, boolean>>({});
  const imageErrors = reactive<Record<string, Error[]>>({});
  const imageListenerCleanup: Record<string, () => void> = {};
  const deletionCallbacks = new Set<(deletedIDs: string[]) => void>();

  function onImageDeleted(callback: (deletedIDs: string[]) => void) {
    deletionCallbacks.add(callback);
    return () => deletionCallbacks.delete(callback);
  }

  function getVtkImageData(id: Maybe<string>): Maybe<vtkImageData> {
    if (!id) return null;
    const image = imageById[id];
    if (!image) return null;
    const data = image.getVtkImageData();
    // A deleted vtkImageData keeps its closures but loses its model, so every
    // getter returns undefined rather than throwing on access.
    if (!data || data.isDeleted()) return null;
    // ProgressiveImage initializes with empty vtkImageData before actual data loads.
    // VTK.js volume renderer crashes on empty data (null scalar texture).
    if (!data.getPointData().getScalars()?.getData()?.length) return null;
    return data;
  }

  function getImageMetadata(id: Maybe<string>): Maybe<ImageMetadata> {
    if (!id) return null;
    return imageById[id]?.getImageMetadata() ?? null;
  }

  function registerListeners(id: string, reportError: typeof addError) {
    const data = imageById[id];
    const onStatus = (status: ProgressiveImageStatus) => {
      imageStatus[id] = status;
    };
    const onLoading = (loading: boolean) => {
      if (loading && !imageLoading[id]) delete imageErrors[id];
      imageLoading[id] = loading;
    };
    // One notice per load: a failed series reports every slice it lost.
    const onError = (error: Error) => {
      imageErrors[id] ??= [];
      imageErrors[id].push(error);
      if (imageErrors[id].length === 1)
        reportError(`Error loading ${data.getName()}`, { error });
    };

    imageListenerCleanup[id] = () => {
      data.removeEventListener('status', onStatus);
      data.removeEventListener('loading', onLoading);
      data.removeEventListener('error', onError);
    };

    data.addEventListener('status', onStatus);
    data.addEventListener('loading', onLoading);
    data.addEventListener('error', onError);
  }

  function unregisterListeners(id: string) {
    imageListenerCleanup[id]?.();
    delete imageListenerCleanup[id];
  }

  /**
   * Adds a progressive image.
   *
   * If an ID is provided and the ID already exists,
   * the image is assumed to be the same.
   * @param data
   * @param options `reportError` tells the user a load failed; the message store by default.
   * @returns
   */
  function addProgressiveImage(
    data: ProgressiveImage,
    options: { id?: string; reportError?: typeof addError } = {}
  ): string {
    const id = options.id ?? idStore.nextId();
    if (id in imageById) return id;

    imageById[id] = markRaw(data);
    imageStatus[id] = data.getStatus();
    imageLoading[id] = data.isLoading();
    imageIds.value.push(id);

    registerListeners(id, options.reportError ?? addError);
    data.startLoad();
    return id;
  }

  function addVTKImageData(
    imageData: vtkImageData,
    name: string,
    options: { id?: string; headerMetadata?: Map<string, string> } = {}
  ) {
    const image = new LoadedVtkImage(imageData, name);
    if (options.headerMetadata) image.headerMetadata = options.headerMetadata;
    return addProgressiveImage(image, { id: options.id });
  }

  function removeImage(id: string) {
    if (!(id in imageById)) return;
    const image = imageById[id];
    unregisterListeners(id);

    const idx = imageIds.value.indexOf(id);
    if (idx > -1) imageIds.value.splice(idx, 1);
    delete imageById[id];
    delete imageStatus[id];
    delete imageLoading[id];
    delete imageErrors[id];

    // Vue tears down image consumers in its next update flush. Keep the VTK
    // object alive until those consumers have detached their actors and event
    // handlers, but make it unreachable from the cache immediately.
    void nextTick(() => image.dispose());
    [...deletionCallbacks].forEach((callback) => callback([id]));
  }

  /**
   * Updates an existing image's VTK data while maintaining the same ID.
   */
  function updateVTKImageData(id: string, newImageData: vtkImageData): void {
    const progressiveImage = imageById[id];
    const oldImageData = progressiveImage.vtkImageData.value;

    progressiveImage.vtkImageData.value = newImageData;
    // trigger texture update
    newImageData.modified();

    if (oldImageData && oldImageData !== newImageData) {
      oldImageData.delete();
    }
  }

  return {
    imageIds,
    imageById,
    imageStatus,
    imageLoading,
    imageErrors,
    getVtkImageData,
    getImageMetadata,
    onImageDeleted,
    addProgressiveImage,
    addVTKImageData,
    updateVTKImageData,
    removeImage,
  };
});
