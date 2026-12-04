import { computed, shallowRef } from 'vue';
import mitt from 'mitt';
import type vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import type { JsonCompatible } from '@itk-wasm/image-io';
import {
  getDatasetModality,
  isMonochrome1,
} from '@/src/dicom/core/metadata/datasetAccess';
import {
  loadVolume,
  middleSlot,
  type Extent,
  type VolumeUpdate,
} from '@/src/dicom/core/volume/loadVolume';
import { readBytes } from '@/src/dicom/core/source/byteSource';
import type { DicomRuntime } from '@/src/dicom/core/runtime/createDicomRuntime';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import type { Volume } from '@/src/dicom/core/volume/allocateVolume';
import {
  applyVolumeUpdate,
  sliceThumbnail,
  toVtkImageData,
} from '@/src/dicom/vtk/volumeImage';
import {
  encodeThumbnailToUri,
  type ThumbnailSlice,
} from '@/src/dicom/vtk/thumbnail';
import {
  BaseProgressiveImage,
  type ProgressiveImageEvents,
} from '@/src/core/progressiveImage';
import {
  readDicomSegmentation,
  type ReadOverlappingSegmentationMeta,
} from '@/src/io/dicom';
import { convertItkToVtkImage } from '@/src/io/convertItkToVtkImage';
import { useDicomRuntimeStore } from '@/src/store/dicom-runtime';
import { ensureError } from '@/src/utils';
import { abortError } from '@/src/dicom/core/utils';

const ANNOUNCE_INTERVAL_MS = 30;

type DicomVolumeImageEvents = ProgressiveImageEvents & {
  /** A decoded region of the current image, as an inclusive extent. */
  extentLoaded: Extent;
};

type SegmentationResult = {
  image: vtkImageData;
  metadata: JsonCompatible & ReadOverlappingSegmentationMeta;
};

export type DicomVolumeImageInit = {
  runtime?: Pick<
    DicomRuntime,
    'decoders' | 'decodeConcurrency' | 'readConcurrency' | 'signal'
  >;
  readSegmentation?: (bytes: Uint8Array) => Promise<SegmentationResult>;
  encodeThumbnail?: (slice: ThumbnailSlice) => string;
  /** The slice the user is looking at, loaded first; undefined for the middle. */
  focus?: () => number | undefined;
};

type Content =
  | {
      kind: 'volume';
      volume: Volume;
      /** 1 where the current load failed a slice, indexed by slice. */
      failed: Uint8Array;
      /** No slice before it is unsettled. */
      settledBelow: number;
    }
  | {
      kind: 'segmentation';
      instance: Instance;
      loaded: boolean;
      /** The last load failed, so no thumbnail is coming. */
      failed: boolean;
    };

const readSegmentationBytes = async (bytes: Uint8Array) => {
  const result = await readDicomSegmentation(bytes);
  return {
    image: convertItkToVtkImage(result.segImage),
    metadata: result.metaInfo,
  };
};

/**
 * Whether every slice loaded or failed. Within one load neither mark is
 * cleared, so the scan resumes where it last stopped.
 */
function volumeSettled(content: Content & { kind: 'volume' }) {
  const { volume, failed } = content;
  let slice = content.settledBelow;
  while (
    slice < failed.length &&
    (volume.loaded[slice] === 1 || failed[slice] === 1)
  )
    slice += 1;
  content.settledBelow = slice;
  return slice === failed.length;
}

const contentComplete = (content: Content | undefined) => {
  if (!content) return false;
  if (content.kind === 'segmentation') return content.loaded;
  return volumeSettled(content) && content.volume.loaded.includes(1);
};

// Nothing is left to read, so starting a load would only flicker `loading`.
const fullyLoaded = (content: Content) =>
  content.kind === 'segmentation'
    ? content.loaded
    : !content.volume.loaded.includes(0);

// The loaded slice nearest the middle, once loading can add no more.
function fallbackSlice(volume: Volume) {
  const middle = middleSlot(volume);
  const below = volume.loaded.lastIndexOf(1, middle);
  const above = volume.loaded.indexOf(1, middle);
  if (above === -1) return below === -1 ? undefined : below;
  return below !== -1 && middle - below <= above - middle ? below : above;
}

/**
 * The app's handle on one DICOM dataset: the current volume, its vtkImageData
 * and the one load that fills it. A new volume replaces the image and stops
 * the load; disposing aborts it.
 */
export default class DicomVolumeImage extends BaseProgressiveImage {
  private content?: Content;
  private readonly instances = shallowRef<readonly Instance[]>([]);

  private load?: AbortController;

  private disposed = false;

  private thumbnail?: Promise<string | null>;

  /** Settles the pending thumbnail once its slice is known; absent when none is pending. */
  private settleThumbnail?: () => void;

  private readonly events = mitt<DicomVolumeImageEvents>();

  private readonly init: Required<Omit<DicomVolumeImageInit, 'focus'>> &
    Pick<DicomVolumeImageInit, 'focus'>;

  public segBuildInfo?: SegmentationResult['metadata'];

  constructor(init: DicomVolumeImageInit = {}) {
    super();
    this.init = {
      ...init,
      runtime: init.runtime ?? useDicomRuntimeStore().runtime,
      readSegmentation: init.readSegmentation ?? readSegmentationBytes,
      encodeThumbnail: init.encodeThumbnail ?? encodeThumbnailToUri,
    };
    this.loaded = computed(
      () => !this.loading.value && this.status.value === 'complete'
    );
  }

  /** The instances the current image is built from, in planned order. */
  getInstances() {
    return this.instances.value;
  }

  /** The volume being shown, or undefined before one is set and for SEG. */
  getVolume() {
    return this.content?.kind === 'volume' ? this.content.volume : undefined;
  }

  getModality() {
    return getDatasetModality(this.getInstances()[0]?.dataset);
  }

  /** Shows a newly allocated volume; slices it already holds stay loaded. */
  setVolume(volume: Volume) {
    this.replaceContent({
      kind: 'volume',
      volume,
      failed: new Uint8Array(volume.dimensions[2]),
      settledBelow: 0,
    });
    this.replaceImage(toVtkImageData(volume));
    this.settleThumbnail?.();
  }

  /** A SEG object, which the segmentation reader turns into a labelmap. */
  setSegmentation(instance: Instance) {
    this.replaceContent({
      kind: 'segmentation',
      instance,
      loaded: false,
      failed: false,
    });
    this.settleThumbnail?.();
  }

  startLoad() {
    const { content } = this;
    if (this.disposed || this.load || !content || fullyLoaded(content)) return;
    const controller = new AbortController();
    this.load = controller;
    this.setLoading(true);
    const run =
      content.kind === 'volume'
        ? this.loadPixels(content, controller.signal)
        : this.loadSegmentation(content, controller.signal);
    run
      .catch((error) => {
        if (!controller.signal.aborted)
          this.events.emit('error', ensureError(error));
      })
      .finally(() => {
        if (this.load === controller) this.finishLoad();
      });
  }

  stopLoad() {
    this.load?.abort(abortError('DICOM loading stopped'));
    this.finishLoad();
  }

  getThumbnail(): Promise<string | null> {
    if (this.disposed) return Promise.reject(abortError('Image disposed'));
    this.thumbnail ??= new Promise((resolve, reject) => {
      this.settleThumbnail = () => {
        const slice = this.disposed ? undefined : this.thumbnailSlice();
        if (slice === 'pending') return;
        this.settleThumbnail = undefined;
        if (this.disposed) reject(abortError('Image disposed'));
        else if (slice === undefined) resolve(null);
        else
          resolve(
            this.init.encodeThumbnail(
              sliceThumbnail(
                this.vtkImageData.value,
                slice,
                isMonochrome1(this.getInstances()[0]?.dataset)
              )
            )
          );
      };
      this.settleThumbnail();
    });
    return this.thumbnail;
  }

  addEventListener<T extends keyof DicomVolumeImageEvents>(
    type: T,
    callback: (info: DicomVolumeImageEvents[T]) => void
  ) {
    this.events.on(type, callback);
  }

  removeEventListener<T extends keyof DicomVolumeImageEvents>(
    type: T,
    callback: (info: DicomVolumeImageEvents[T]) => void
  ) {
    this.events.off(type, callback);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.load?.abort(abortError('Image disposed'));
    this.load = undefined;
    this.settleThumbnail?.();
    this.events.all.clear();
    super.dispose();
    this.vtkImageData.value.delete();
  }

  private replaceContent(content: Content) {
    this.stopLoad();
    this.content = content;
    this.instances.value =
      content.kind === 'volume' ? content.volume.members : [content.instance];
    this.forgetSettledThumbnail();
    this.segBuildInfo = undefined;
    this.updateStatus();
  }

  // A pending thumbnail settles from what loads next instead.
  private forgetSettledThumbnail() {
    if (!this.settleThumbnail) this.thumbnail = undefined;
  }

  private replaceImage(image: vtkImageData) {
    const previous = this.vtkImageData.value;
    this.vtkImageData.value = image;
    if (previous !== image) previous.delete();
  }

  private finishLoad() {
    this.load = undefined;
    this.setLoading(false);
  }

  private setLoading(loading: boolean) {
    if (this.loading.value === loading) return;
    this.loading.value = loading;
    this.events.emit('loading', loading);
    this.settleThumbnail?.();
  }

  private updateStatus() {
    const status = contentComplete(this.content) ? 'complete' : 'incomplete';
    if (this.status.value === status) return;
    this.status.value = status;
    this.events.emit('status', status);
  }

  /** 'pending' while the slice to show may still load; undefined for none. */
  private thumbnailSlice() {
    const { content } = this;
    if (!content) return 'pending';
    if (content.kind === 'segmentation') {
      if (content.loaded) return 0;
      return content.failed ? undefined : 'pending';
    }
    const middle = middleSlot(content.volume);
    if (content.volume.loaded[middle] === 1) return middle;
    if (!volumeSettled(content)) return 'pending';
    return fallbackSlice(content.volume);
  }

  private onUpdate(
    content: Content & { kind: 'volume' },
    image: vtkImageData,
    update: VolumeUpdate
  ) {
    if ('error' in update) {
      const [, , , , first, last] = update.extent;
      content.failed.fill(1, first, last + 1);
      this.events.emit('error', update.error);
    } else {
      applyVolumeUpdate(image, update);
      this.events.emit('extentLoaded', update.extent);
    }
    // Consumers read complete together with not loading, as one transition,
    // and a later startLoad may retry at once without waiting for the reads.
    if (volumeSettled(content)) this.finishLoad();
    this.updateStatus();
    this.settleThumbnail?.();
  }

  private async loadPixels(
    content: Content & { kind: 'volume' },
    signal: AbortSignal
  ) {
    const { volume } = content;
    const image = this.vtkImageData.value;
    content.failed.fill(0);
    content.settledBelow = 0;
    this.forgetSettledThumbnail();
    const updates = loadVolume(volume, {
      runtime: this.init.runtime,
      signal,
      focus: () => this.init.focus?.() ?? middleSlot(volume),
    });
    // Slices that finish close together are announced together, since each
    // announcement can cost every view a texture upload.
    const pending: VolumeUpdate[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    const announce = () => {
      clearTimeout(timer);
      timer = undefined;
      const batch = pending.splice(0);
      // A replaced volume's slices and errors are not the new one's.
      if (this.vtkImageData.value !== image) return;
      batch.forEach((update) => this.onUpdate(content, image, update));
    };
    try {
      for await (const update of updates) {
        pending.push(update);
        timer ??= setTimeout(announce, ANNOUNCE_INTERVAL_MS);
      }
    } finally {
      // A yielded slice is marked loaded and is never decoded again, so it is
      // announced even when the load was stopped before its turn.
      announce();
    }
  }

  private async loadSegmentation(
    content: Content & { kind: 'segmentation' },
    signal: AbortSignal
  ) {
    content.failed = false;
    this.forgetSettledThumbnail();
    try {
      await this.readSegmentationContent(content, signal);
    } catch (error) {
      if (!signal.aborted) content.failed = true;
      throw error;
    }
  }

  private async readSegmentationContent(
    content: Content & { kind: 'segmentation' },
    signal: AbortSignal
  ) {
    const bytes = await readBytes(content.instance.source, signal);
    const result = await this.init.readSegmentation(bytes);
    if (signal.aborted) {
      result.image.delete();
      return;
    }
    this.segBuildInfo = result.metadata;
    this.replaceImage(result.image);
    content.loaded = true;
    this.finishLoad();
    this.updateStatus();
    this.settleThumbnail?.();
  }
}
