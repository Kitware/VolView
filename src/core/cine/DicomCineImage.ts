// Backing image for multi-frame ultrasound clips. Owns a single 2D
// vtkImageData with 3-component RGB scalars. Frames decode through the DICOM
// runtime's decoders, as volumes do, and decoded frames live in an LRU cache.

import vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import vtkDataArray from '@kitware/vtk.js/Common/Core/DataArray';

import { BaseProgressiveImage } from '@/src/core/progressiveImage';
import { ultrasoundCalibration } from '@/src/dicom/core/metadata/ultrasoundRegion';
import { readPixelSpacing } from '@/src/dicom/core/metadata/spatialMetadata';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import { planDecode } from '@/src/dicom/core/pixels/decoderTable';
import {
  type DecodedPixels,
  type DecodeUnit,
  frameCount,
} from '@/src/dicom/core/pixels/pixelDecoder';
import type { DicomRuntime } from '@/src/dicom/core/runtime/createDicomRuntime';
import { WorkerFailure } from '@/src/dicom/core/runtime/comlinkLane';
import {
  readCovering,
  readRetrying,
  retryMayHelp,
  type RetryOptions,
} from '@/src/dicom/core/source/byteSource';
import {
  abortError,
  ensureError,
  highest,
  linkedController,
} from '@/src/dicom/core/utils';
import {
  getVolumeBufferType,
  instancePixelFormats,
} from '@/src/dicom/core/volume/pixelFormat';
import {
  cannotDecode,
  frameRunName,
  instanceName,
  unitFailure,
} from '@/src/dicom/core/volume/loadVolume';
import { imageDataToPngUri } from '@/src/dicom/vtk/thumbnail';
import { useDicomRuntimeStore } from '@/src/store/dicom-runtime';
import { type CineHeader, readCineHeader } from './cineInstance';
import { asDisplayRgb, clipDisplay, type ClipDisplay } from './displayRgb';
import {
  DEFAULT_BUDGET_BYTES,
  type DecodedFrame,
  FrameCache,
  copyDecodedFrameToRgb,
} from './frameCache';

/** Display spacing, and a warning when the calibration is unusable. */
function calibrate({ dataset }: Instance) {
  const calibration = ultrasoundCalibration(dataset);
  return {
    spacing: calibration?.spacing ?? readPixelSpacing(dataset),
    warnings: calibration?.warning ? [calibration.warning] : [],
  };
}

/** Encodes an RGB frame as a PNG data URI, or undefined without a 2D canvas. */
function encodeFrameToUri({ width, height, rgb }: DecodedFrame) {
  const image = new ImageData(width, height);
  const rgba = image.data;
  for (let pixel = 0; pixel < width * height; pixel++) {
    rgba[pixel * 4] = rgb[pixel * 3];
    rgba[pixel * 4 + 1] = rgb[pixel * 3 + 1];
    rgba[pixel * 4 + 2] = rgb[pixel * 3 + 2];
    rgba[pixel * 4 + 3] = 255;
  }
  return imageDataToPngUri(image);
}

type EncodeThumbnail = (frame: DecodedFrame) => string | undefined;

export type DicomCineImageOptions = {
  /** Decodes the frames; the application's runtime when absent. */
  runtime?: DicomRuntime;
  encodeThumbnail?: EncodeThumbnail;
  /** Milliseconds to wait before retry `retry` of a read, the first being 1. */
  retryDelay?: RetryOptions['retryDelay'];
};

type ClipPlan =
  | Readonly<{ units: readonly DecodeUnit[]; unitOf: readonly number[] }>
  | Readonly<{ error: Error }>;

/** One instance's frames: how they decode, and what is known of them. */
type Clip = {
  readonly instance: Instance;
  readonly header: CineHeader;
  readonly display: ClipDisplay;
  readonly plan: ClipPlan;
  /** Aborts the clip's reads and decodes once a copy replaces it or on dispose. */
  readonly reads: AbortController;
  /** Each unit's bytes, read together once. A failed read is forgotten. */
  bytes?: Promise<Uint8Array[]>;
  /** Units being decoded, by index. */
  readonly decoding: Map<number, Promise<DecodedFrame[]>>;
  /** Frames that failed to decode, which would fail the same way again. */
  readonly failed: Map<number, Error>;
};

/**
 * The most frames a clip loads. Its plan holds an entry per declared frame,
 * so a header declaring millions would exhaust memory before a byte is read.
 * This is about an hour of cine at 30 frames a second.
 */
export const MOST_CLIP_FRAMES = 100_000;

/**
 * The units the runtime's decoders read an instance's frames in, a frame a
 * unit where frames decode apart, as volumes would decode them.
 */
function planClip(instance: Instance, runtime: DicomRuntime): ClipPlan {
  const declared = frameCount(instance.dataset);
  if (declared > MOST_CLIP_FRAMES)
    return {
      error: cannotDecode(
        instance,
        new Error(
          `Number of Frames is ${declared}; a clip of more than ${MOST_CLIP_FRAMES} frames is not loaded`
        )
      ),
    };
  const target = getVolumeBufferType(instancePixelFormats(instance));
  const plan = planDecode(runtime.decoders, instance, target, {
    framesPerUnit: 1,
  });
  if ('error' in plan) return { error: cannotDecode(instance, plan.error) };
  const unitOf: number[] = [];
  plan.units.forEach(({ firstFrame, frames }, index) => {
    for (let frame = firstFrame; frame < firstFrame + frames; frame += 1)
      unitOf[frame] = index;
  });
  return { units: plan.units, unitOf };
}

/** The unit's frames that decoded, as RGB to show. */
const displayFrames = (
  pixels: DecodedPixels,
  unit: DecodeUnit,
  display: ClipDisplay
) => {
  const [width, height, frames] = pixels.size;
  return Array.from(
    { length: Math.min(frames, unit.frames) },
    (_, frame): DecodedFrame => ({
      width,
      height,
      rgb: asDisplayRgb(pixels, frame, display),
    })
  );
};

/**
 * Why the `frames` frames from `first` did not decode, as one error for them
 * all.
 */
const framesFailure = (
  clip: Clip,
  first: number,
  frames: number,
  cause: unknown
) => unitFailure(frameRunName(clip.instance, first, frames), 'decoded', cause);

/** Room for every frame of the largest unit, which decodes all at once. */
function cacheFor({ header, plan }: Clip) {
  const unitFrames =
    'units' in plan ? highest(plan.units.map(({ frames }) => frames)) : 1;
  const frameBytes = header.cols * header.rows * 3;
  return new FrameCache(
    Math.max(DEFAULT_BUDGET_BYTES, unitFrames * frameBytes)
  );
}

export default class DicomCineImage extends BaseProgressiveImage {
  private clip: Clip;
  private cache: FrameCache;

  private readonly runtime: DicomRuntime;
  /** Aborts reads and decodes on dispose or runtime disposal, never one frame's. */
  private readonly lifetime: AbortController;
  private readonly scalarBuffer: Uint8Array;

  /** Why errors already reported this load attempt failed. */
  private reported = new Set<string>();

  /** What the user should be told about the clip, as [title, details]. */
  readonly warnings: ReadonlyArray<readonly [string, string]>;

  private readonly encodeThumbnail: EncodeThumbnail;
  private readonly retryDelay: RetryOptions['retryDelay'];
  private thumbnailPromise?: Promise<string | undefined>;
  private disposed = false;

  constructor(instance: Instance, options: DicomCineImageOptions = {}) {
    super();

    this.runtime = options.runtime ?? useDicomRuntimeStore().runtime;
    this.lifetime = linkedController(this.runtime.signal).controller;
    this.encodeThumbnail = options.encodeThumbnail ?? encodeFrameToUri;
    this.retryDelay = options.retryDelay;
    this.clip = this.openClip(instance);
    this.cache = cacheFor(this.clip);

    // Build the single 2D vtkImageData. 3-component RGB uint8. A header
    // without a size loads one pixel, and fails as a clip with no plan.
    const cols = Math.max(1, this.clip.header.cols);
    const rows = Math.max(1, this.clip.header.rows);
    this.scalarBuffer = new Uint8Array(cols * rows * 3);
    const imageData = vtkImageData.newInstance();
    imageData.setExtent([0, cols - 1, 0, rows - 1, 0, 0]);
    const { spacing, warnings } = calibrate(instance);
    this.warnings = warnings;
    imageData.setSpacing([spacing[0], spacing[1], 1]);
    imageData.setOrigin([0, 0, 0]);
    imageData.setDirection([1, 0, 0, 0, 1, 0, 0, 0, 1]);

    const scalars = vtkDataArray.newInstance({
      numberOfComponents: 3,
      values: this.scalarBuffer,
    });
    scalars.setRange({ min: 0, max: 255 }, 0);
    scalars.setRange({ min: 0, max: 255 }, 1);
    scalars.setRange({ min: 0, max: 255 }, 2);
    imageData.getPointData().setScalars(scalars);

    this.vtkImageData.value = imageData;
  }

  private openClip(instance: Instance): Clip {
    const header = readCineHeader(instance);
    return {
      instance,
      header,
      display: clipDisplay(instance),
      plan:
        header.cols && header.rows
          ? planClip(instance, this.runtime)
          : {
              error: cannotDecode(
                instance,
                new Error('The header declares no Rows or Columns')
              ),
            },
      reads: linkedController(this.lifetime.signal).controller,
      decoding: new Map(),
      failed: new Map(),
    };
  }

  startLoad(): void {
    // Decode frame 0 so the canonical vtkImageData has valid scalars for
    // consumers that read it synchronously (thumbnail, getVtkImageData).
    if (this.disposed || this.status.value === 'complete') return;
    // A new attempt decodes failed frames again and reports what still fails.
    this.clip.failed.clear();
    this.reported = new Set();
    this.setLoading(true);
    this.requestFrame(0).catch(() => {
      // requestFrame already routed the error through reportError.
    });
  }

  private showFirstFrame(frame: DecodedFrame) {
    copyDecodedFrameToRgb(frame, this.scalarBuffer);
    this.vtkImageData.value.getPointData().getScalars().modified();
    this.vtkImageData.value.modified();
    this.setStatus('complete');
    this.setLoading(false);
    // A thumbnail asked for before this frame read may have come back empty.
    this.thumbnailRevision.value += 1;
  }

  /**
   * The instance whose copies a re-import keeps, once its pixels are in
   * memory. A clip that has not loaded, even one still loading, reads the
   * copy the re-import brings instead.
   */
  keptInstances() {
    return this.isLoaded() ? [this.clip.instance] : [];
  }

  /** What the instance being read shows and plays. */
  get header(): CineHeader {
    return this.clip.header;
  }

  /**
   * Reads a clip that has not loaded from a copy of its instance, which may
   * store its frames in another encoding. The registry swaps in only a copy
   * with the same planning facts, rows, columns and frames among them, so
   * the copy fills the same image.
   */
  resupply(instance: Instance) {
    if (this.status.value === 'complete') return;
    this.clip.reads.abort(abortError('Clip resupplied'));
    this.clip = this.openClip(instance);
    this.cache = cacheFor(this.clip);
  }

  stopLoad(): void {
    // Nothing to interrupt: frames decode on demand, and a decode is never
    // stopped partway, since stopping a worker's decode restarts the worker.
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.lifetime.abort(abortError('Image disposed'));
    super.dispose();
    this.cache.clear();
    this.vtkImageData.value.delete();
  }

  getInstances(): readonly Instance[] {
    return [this.clip.instance];
  }

  getNumberOfFrames(): number {
    return this.header.numberOfFrames;
  }

  getThumbnail(): Promise<string | undefined> {
    if (this.disposed) return Promise.resolve(undefined);
    if (this.thumbnailPromise) return this.thumbnailPromise;
    const thumbnail = (async () => {
      try {
        return this.encodeThumbnail(await this.getFrame(0));
      } catch {
        return undefined;
      }
    })();
    this.thumbnailPromise = thumbnail;
    // A failed read is not cached, so a later call tries again.
    thumbnail.then((uri) => {
      if (uri === undefined && this.thumbnailPromise === thumbnail)
        this.thumbnailPromise = undefined;
    });
    return thumbnail;
  }

  // Concurrent requests for frames of one unit share a single decode.
  async getFrame(frameIndex: number): Promise<DecodedFrame> {
    if (this.disposed) {
      throw new Error('DicomCineImage is disposed');
    }
    const clamped = Math.max(
      0,
      Math.min(this.header.numberOfFrames - 1, frameIndex | 0)
    );

    // Keep cache warm during forward playback when the clip exceeds the cache budget.
    this.prefetchNext(clamped);

    const cached = this.cache.get(clamped);
    if (cached) return cached;

    return this.requestFrame(clamped);
  }

  private prefetchNext(currentFrame: number): void {
    const total = this.header.numberOfFrames;
    const { plan, decoding, failed } = this.clip;
    if (total <= 1 || 'error' in plan) return;
    const next = (currentFrame + 1) % total;
    if (
      this.cache.has(next) ||
      failed.has(next) ||
      decoding.has(plan.unitOf[next])
    )
      return;
    this.requestFrame(next).catch(() => {});
  }

  private requestFrame(frame: number) {
    const { clip } = this;
    return this.frameOf(clip, frame).catch((error) => {
      // A copy supplied meanwhile is read instead.
      const current = clip === this.clip && !this.lifetime.signal.aborted;
      if (current) this.reportError(error);
      throw error;
    });
  }

  // Clear the loading flag too — otherwise the spinner persists past a bad
  // first-frame decode.
  private reportError(err: unknown): void {
    const error = ensureError(err);
    this.setLoading(false);
    // Frame errors name their frame, so frames that fail for one reason,
    // as a codec rejecting every frame or frames past the end of Pixel Data,
    // differ only in that; report each reason once.
    const { cause } = error;
    const reason = cause instanceof Error ? cause.message : error.message;
    if (this.reported.has(reason)) return;
    this.reported.add(reason);
    this.events.emit('error', error);
  }

  private async frameOf(clip: Clip, frame: number) {
    const { plan } = clip;
    if ('error' in plan) throw plan.error;
    const failed = clip.failed.get(frame);
    if (failed) throw failed;
    const index = plan.unitOf[frame];
    if (index === undefined)
      throw framesFailure(clip, frame, 1, new Error('No decode unit holds it'));
    const decoded = (await this.decodeUnit(clip, plan.units, index))[
      frame - plan.units[index].firstFrame
    ];
    if (decoded) return decoded;
    throw (
      clip.failed.get(frame) ??
      framesFailure(clip, frame, 1, new Error('The decoder returned no frame'))
    );
  }

  // A read that fails in a way asking again may fix is retried while its
  // clip is the one being read. A failed read is forgotten, so the next
  // request reads again. One read holds every frame, so its failure names
  // the file alone.
  private readUnits(clip: Clip, units: readonly DecodeUnit[]) {
    if (clip.bytes) return clip.bytes;
    const { signal } = clip.reads;
    let attempts = 0;
    const bytes = readRetrying(
      (attempt) => {
        attempts = attempt;
        // Every unit's bytes from one read of the span they cover.
        return readCovering(
          clip.instance.source,
          signal,
          units.map(({ range }) => range)
        );
      },
      {
        signal,
        retryDelay: this.retryDelay,
        shouldRetry: (error) => clip === this.clip && retryMayHelp(error),
      }
    ).catch((error) => {
      if (clip.bytes === bytes) clip.bytes = undefined;
      if (signal.aborted) throw error;
      throw unitFailure(instanceName(clip.instance), 'read', error, attempts);
    });
    clip.bytes = bytes;
    return bytes;
  }

  /**
   * The frames of unit `index` that decode. A failed decode is remembered
   * for each frame it lost, as one error, so playback neither decodes nor
   * reports it again; a failed read or worker rejects, so the next request
   * tries again.
   */
  private decodeUnit(clip: Clip, units: readonly DecodeUnit[], index: number) {
    const inFlight = clip.decoding.get(index);
    if (inFlight) return inFlight;
    const unit = units[index];
    const decoding = (async () => {
      const read = (await this.readUnits(clip, units))[index];
      // A decoder of a clip's only unit may take bytes that span their
      // buffer, and the clip keeps its read for later decodes. Units that
      // share one read only view it.
      const bytes =
        units.length === 1 && read.byteLength === read.buffer.byteLength
          ? read.slice()
          : read;
      const end = unit.firstFrame + unit.frames;
      let frames: DecodedFrame[] = [];
      let failure: unknown;
      try {
        const pixels = await unit.decode(bytes, clip.reads.signal);
        frames = displayFrames(pixels, unit, clip.display);
        if (frames.length < unit.frames)
          failure =
            pixels.missing ??
            new Error(`Decoded ${frames.length} of ${unit.frames} frames`);
      } catch (error) {
        if (clip.reads.signal.aborted) throw error;
        // A fresh worker may decode the unit, so it is not remembered.
        if (error instanceof WorkerFailure)
          throw framesFailure(clip, unit.firstFrame, unit.frames, error);
        failure = error;
      }
      const lost = unit.firstFrame + frames.length;
      if (lost < end) {
        const error = framesFailure(clip, lost, end - lost, failure);
        for (let frame = lost; frame < end; frame += 1)
          clip.failed.set(frame, error);
      }
      this.keep(clip, unit, frames);
      return frames;
    })().finally(() => {
      if (clip.decoding.get(index) === decoding) clip.decoding.delete(index);
    });
    clip.decoding.set(index, decoding);
    return decoding;
  }

  /** Caches the frames of the clip being read; the first completes it. */
  private keep(clip: Clip, unit: DecodeUnit, frames: DecodedFrame[]) {
    if (this.disposed || clip !== this.clip) return;
    frames.forEach((frame, offset) =>
      this.cache.set(unit.firstFrame + offset, frame)
    );
    const [first] = frames;
    if (unit.firstFrame === 0 && first && this.status.value !== 'complete')
      this.showFirstFrame(first);
  }
}
