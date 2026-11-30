import { shallowRef } from 'vue';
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
  type LoadVolumeOptions,
  type VolumeUpdate,
} from '@/src/dicom/core/volume/loadVolume';
import { readBytes, readRetrying } from '@/src/dicom/core/source/byteSource';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import {
  memberLoaded,
  memberSpan,
  type Volume,
} from '@/src/dicom/core/volume/allocateVolume';
import {
  applyVolumeUpdates,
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
import { ensureError, getErrorDetail, plural } from '@/src/utils';
import { getConsistentDicomWindowRange } from '@/src/utils/dicomWindowRange';
import { abortError } from '@/src/dicom/core/utils';

const ANNOUNCE_INTERVAL_MS = 30;

/** Failures a load's notice lists before it counts the rest. */
const LISTED_FAILURES = 10;

type DicomVolumeImageEvents = ProgressiveImageEvents & {
  /** Decoded regions of the current image, as inclusive extents. */
  extentsLoaded: Extent[];
};

type SegmentationResult = {
  image: vtkImageData;
  metadata: JsonCompatible & ReadOverlappingSegmentationMeta;
};

export type DicomVolumeImageInit = {
  runtime?: LoadVolumeOptions['runtime'];
  readSegmentation?: (bytes: Uint8Array) => Promise<SegmentationResult>;
  encodeThumbnail?: (slice: ThumbnailSlice) => string;
  /** The slice the user is looking at, loaded first; undefined for the middle. */
  focus?: () => number | undefined;
  /** Milliseconds to wait before retry `retry` of a read, the first being 1. */
  retryDelay?: LoadVolumeOptions['retryDelay'];
};

type Content =
  | {
      kind: 'volume';
      volume: Volume;
      /** 1 where the current load failed a slice, indexed by slice. */
      failed: Uint8Array;
      /** No slice before it is unsettled. */
      settledBelow: number;
      /** Why the current load failed slices, in the order it was told. */
      failures: Error[];
      /** The current load has told what it left blank. */
      reported: boolean;
    }
  | {
      kind: 'segmentation';
      instance: Instance;
      loaded: boolean;
      /** The last load failed, so no thumbnail is coming. */
      failed: boolean;
    };

type VolumeContent = Content & { kind: 'volume' };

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
function volumeSettled(content: VolumeContent) {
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

/** Marks the slices an update spans failed, if it is a failure. */
function markFailed({ failed }: VolumeContent, update: VolumeUpdate) {
  if (!('error' in update)) return;
  const [, , , , first, last] = update.extent;
  failed.fill(1, first, last + 1);
}

/** Slices the current load failed that hold no pixels. */
const blankSlices = ({ volume, failed }: VolumeContent) =>
  failed.reduce(
    (count, isFailed, slice) =>
      isFailed === 1 && volume.loaded[slice] === 0 ? count + 1 : count,
    0
  );

const counted = (count: number, noun: string) =>
  `${count} ${plural(count, noun)}`;

/**
 * Everything one load left blank as one error, so the user is told once how
 * many slices are missing and why, however many failed.
 */
function missingSlicesError(
  volume: Volume,
  missing: number,
  failures: readonly Error[]
) {
  const total = volume.dimensions[2];
  const listed = failures.slice(0, LISTED_FAILURES);
  const unlisted = failures.length - listed.length;
  const summary =
    missing < total
      ? `${missing} of ${counted(total, 'slice')} could not be loaded and ` +
        `${missing === 1 ? 'is' : 'are'} left blank.`
      : total === 1
        ? 'The only slice could not be loaded.'
        : `None of the ${total} slices could be loaded.`;
  return new AggregateError(
    failures,
    [
      summary,
      ...listed.map(({ message }) => message),
      ...(unlisted > 0 ? [`${counted(unlisted, 'more failure')}.`] : []),
    ].join('\n')
  );
}

/** Runs of slices from `first` up to `end` the load left neither loaded nor failed. */
function unsettledRuns({ volume, failed }: VolumeContent) {
  const runs: Array<{ first: number; end: number }> = [];
  failed.forEach((isFailed, slice) => {
    if (isFailed === 1 || volume.loaded[slice] === 1) return;
    const last = runs.at(-1);
    if (last?.end === slice) last.end += 1;
    else runs.push({ first: slice, end: slice + 1 });
  });
  return runs;
}

/**
 * Fails the slices a load ended without settling, numbered from 1, so nothing
 * waits on a load that has stopped.
 */
function unsettledFailures(content: VolumeContent, cause: unknown) {
  const [columns, rows] = content.volume.dimensions;
  const detail = getErrorDetail(cause, 'loading ended early');
  return unsettledRuns(content).map(({ first, end }): VolumeUpdate => {
    const slices =
      end - first === 1
        ? `slice ${first + 1} was`
        : `slices ${first + 1} to ${end} were`;
    return {
      slot: first,
      extent: [0, columns - 1, 0, rows - 1, first, end - 1],
      error: new Error(`Loading stopped before ${slices} read: ${detail}`, {
        cause,
      }),
    };
  });
}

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
 * The window a one-component thumbnail maps: the first member's linear DICOM
 * window, which the views open with, when it reaches into the slice's values.
 * One that misses them would draw the whole slice in one gray.
 */
function thumbnailWindow(volume: Volume, slice: number) {
  if (volume.components !== 1) return undefined;
  const window = getConsistentDicomWindowRange([volume.members[0].dataset]);
  if (!window) return undefined;
  const [low, high] = window;
  const [min, max] = volume.sliceRanges.subarray(slice * 2, slice * 2 + 2);
  return low < max && high > min ? window : undefined;
}

/**
 * The app's handle on one DICOM dataset: the current volume, its vtkImageData
 * and the one load that fills it. A new volume replaces the image and stops
 * the load; disposing aborts it.
 */
export default class DicomVolumeImage extends BaseProgressiveImage<DicomVolumeImageEvents> {
  private content?: Content;
  private readonly instances = shallowRef<readonly Instance[]>([]);

  private load?: AbortController;

  private disposed = false;

  private thumbnail?: Promise<string | undefined>;

  /** Settles the pending thumbnail once its slice is known; absent when none is pending. */
  private settleThumbnail?: () => void;

  private readonly init: Required<
    Omit<DicomVolumeImageInit, 'focus' | 'retryDelay'>
  > &
    Pick<DicomVolumeImageInit, 'focus' | 'retryDelay'>;

  public segBuildInfo?: SegmentationResult['metadata'];

  /**
   * Slices of the volume the current load failed and left blank: 0 until
   * one fails, final once the load settles. A complete image missing slices
   * shows them blank.
   */
  private missing = 0;

  get missingSlices() {
    return this.missing;
  }

  constructor(init: DicomVolumeImageInit = {}) {
    super();
    this.init = {
      ...init,
      runtime: init.runtime ?? useDicomRuntimeStore().runtime,
      readSegmentation: init.readSegmentation ?? readSegmentationBytes,
      encodeThumbnail: init.encodeThumbnail ?? encodeThumbnailToUri,
    };
  }

  /** The instances the current image is built from, in planned order. */
  getInstances() {
    return this.instances.value;
  }

  /**
   * The instances whose copies a re-import keeps: those whose pixels are in
   * memory and, while a load runs, those it has not failed, so the same
   * files dropped again leave the load alone. Failed ones are read again
   * from the copies the re-import brings or, when the re-import brings the
   * same objects, from the kept ones.
   */
  keptInstances() {
    const { content } = this;
    if (!content) return [];
    const loading = this.load !== undefined;
    if (content.kind === 'segmentation')
      return content.loaded || loading ? [content.instance] : [];
    const { volume, failed } = content;
    return volume.members.filter((_, member) => {
      if (memberLoaded(volume, member)) return true;
      const { first, end } = memberSpan(volume, member);
      return loading && !failed.subarray(first, end).includes(1);
    });
  }

  /** The volume being shown, or undefined before one is set and for SEG. */
  getVolume() {
    return this.content?.kind === 'volume' ? this.content.volume : undefined;
  }

  /** What the user should be told about the volume being shown, as [title, details]. */
  get warnings(): ReadonlyArray<readonly [string, string]> {
    return this.getVolume()?.warnings ?? [];
  }

  getModality() {
    return getDatasetModality(this.getInstances()[0]?.dataset);
  }

  isMonochrome1() {
    return isMonochrome1(this.getInstances()[0]?.dataset);
  }

  /** Shows a newly allocated volume; slices it already holds stay loaded. */
  setVolume(volume: Volume) {
    this.replaceContent({
      kind: 'volume',
      volume,
      failed: new Uint8Array(volume.dimensions[2]),
      settledBelow: 0,
      failures: [],
      reported: false,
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

  getThumbnail(): Promise<string | undefined> {
    if (this.disposed) return Promise.resolve(undefined);
    this.thumbnail ??= new Promise((resolve, reject) => {
      this.settleThumbnail = () => {
        const slice = this.disposed ? undefined : this.thumbnailSlice();
        if (slice === 'pending') return;
        this.settleThumbnail = undefined;
        if (slice === undefined) {
          resolve(undefined);
          return;
        }
        // Loading settles a waiting thumbnail, so an encoding failure rejects
        // the thumbnail instead of throwing into loading.
        try {
          const volume = this.getVolume();
          resolve(
            this.init.encodeThumbnail(
              sliceThumbnail(this.vtkImageData.value, slice, {
                inverted: this.isMonochrome1(),
                window: volume && thumbnailWindow(volume, slice),
              })
            )
          );
        } catch (error) {
          reject(error);
        }
      };
      this.settleThumbnail();
    });
    return this.thumbnail;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.load?.abort(abortError('Image disposed'));
    this.load = undefined;
    this.settleThumbnail?.();
    super.dispose();
    this.vtkImageData.value.delete();
  }

  private replaceContent(content: Content) {
    this.stopLoad();
    this.content = content;
    this.missing = 0;
    this.instances.value =
      content.kind === 'volume' ? content.volume.members : [content.instance];
    this.forgetSettledThumbnail();
    this.segBuildInfo = undefined;
    this.updateStatus();
  }

  // A pending thumbnail settles from what loads next instead.
  private forgetSettledThumbnail() {
    if (this.settleThumbnail || !this.thumbnail) return;
    this.thumbnail = undefined;
    this.thumbnailRevision.value += 1;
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

  protected setLoading(loading: boolean) {
    super.setLoading(loading);
    this.settleThumbnail?.();
  }

  private updateStatus() {
    this.setStatus(contentComplete(this.content) ? 'complete' : 'incomplete');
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

  private onUpdates(
    content: VolumeContent,
    image: vtkImageData,
    updates: VolumeUpdate[]
  ) {
    const extents = updates.flatMap((update) => {
      if ('error' in update) {
        markFailed(content, update);
        content.failures.push(update.error);
        return [];
      }
      return [update.extent];
    });
    applyVolumeUpdates(image, updates);
    if (extents.length > 0) this.events.emit('extentsLoaded', extents);
    if (content.failures.length > 0) this.missing = blankSlices(content);
    // Consumers read complete together with not loading, as one transition,
    // and a later startLoad may retry at once without waiting for the reads.
    if (volumeSettled(content)) {
      this.reportMissing(content);
      this.finishLoad();
    }
    this.updateStatus();
    this.settleThumbnail?.();
  }

  // Once a load, before it stops loading, so a waiter sees the error with it.
  private reportMissing(content: VolumeContent) {
    if (content.reported || this.missing === 0) return;
    content.reported = true;
    this.events.emit(
      'error',
      missingSlicesError(content.volume, this.missing, content.failures)
    );
  }

  private async loadPixels(content: VolumeContent, signal: AbortSignal) {
    const { volume } = content;
    const image = this.vtkImageData.value;
    content.failed.fill(0);
    content.settledBelow = 0;
    content.failures = [];
    content.reported = false;
    this.missing = 0;
    // Slices that failed are being read again, so the volume is incomplete
    // until they settle, and a waiter waits for them.
    this.updateStatus();
    this.forgetSettledThumbnail();
    const updates = loadVolume(volume, {
      runtime: this.init.runtime,
      signal,
      focus: () => this.init.focus?.() ?? middleSlot(volume),
      retryDelay: this.init.retryDelay,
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
      if (batch.length === 0 || this.vtkImageData.value !== image) return;
      this.onUpdates(content, image, batch);
    };
    let stoppedBy: unknown;
    const stopped = () => signal.aborted || this.init.runtime.signal.aborted;
    try {
      for await (const update of updates) {
        // Marked at once, so the kept instances drop a failed slice before
        // its announcement.
        markFailed(content, update);
        pending.push(update);
        timer ??= setTimeout(announce, ANNOUNCE_INTERVAL_MS);
      }
    } catch (error) {
      if (stopped()) throw error;
      stoppedBy = error;
    } finally {
      // A yielded slice is marked loaded and is never decoded again, so it is
      // announced even when the load was stopped before its turn.
      announce();
    }
    // Stopped, disposed or replaced: whatever loads next settles the slices.
    if (stopped() || this.vtkImageData.value !== image) return;
    if (!volumeSettled(content))
      this.onUpdates(content, image, unsettledFailures(content, stoppedBy));
  }

  private async loadSegmentation(
    content: Content & { kind: 'segmentation' },
    signal: AbortSignal
  ) {
    content.failed = false;
    this.forgetSettledThumbnail();
    try {
      const { source } = content.instance;
      const bytes = await readRetrying(() => readBytes(source, signal), {
        signal,
        retryDelay: this.init.retryDelay,
      });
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
    } catch (error) {
      if (!signal.aborted) content.failed = true;
      throw error;
    }
  }
}
