import { computed, effectScope, ref, Ref } from 'vue';
import mitt from 'mitt';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import { ImageMetadata } from '@/src/types/image';
import { onVTKEvent } from '@/src/composables/onVTKEvent';
import { mat3, mat4, vec3 } from 'gl-matrix';
import { defaultLPSDirections } from '@/src/utils/lps';
import { metadataFromVtkImageData } from '@/src/utils/imageMetadata';
import { Bounds } from '@kitware/vtk.js/types';
import { watchImmediate } from '@vueuse/core';
import { NO_NAME } from '@/src/constants';

export type ProgressiveImageStatus = 'complete' | 'incomplete';

export type ProgressiveImageEvents = {
  status: ProgressiveImageStatus;
  loading: boolean;
  error: Error;
};

export type ProgressiveImage = {
  /**
   * A new vtkImageData may be returned at any time while this image is incomplete.
   */
  getVtkImageData(): vtkImageData;
  getImageMetadata(): ImageMetadata;
  startLoad(): void;
  stopLoad(): void;
  getStatus(): ProgressiveImageStatus;
  isLoading(): boolean;
  isLoaded(): boolean;
  // Returns a data-URI thumbnail, or undefined if this image has no thumbnail.
  // The base implementation returns undefined so consumers can call this on any
  // ProgressiveImage without type-narrowing.
  getThumbnail(): Promise<string | undefined>;
  // Grows when a thumbnail returned earlier no longer shows the image.
  thumbnailRevision: Readonly<Ref<number>>;
  // The DICOM instances the image is built from; empty for other sources.
  getInstances(): readonly Instance[];
  addEventListener<T extends keyof ProgressiveImageEvents>(
    type: T,
    callback: (info: ProgressiveImageEvents[T]) => void
  ): void;
  removeEventListener<T extends keyof ProgressiveImageEvents>(
    type: T,
    callback: (info: ProgressiveImageEvents[T]) => void
  ): void;
  dispose(): void;
  getName(): string;
  setName(name: string): void;

  loading: Ref<boolean>;
  loaded: Readonly<Ref<boolean>>;
  status: Ref<ProgressiveImageStatus>;
  vtkImageData: Ref<vtkImageData>;
  imageMetadata: Ref<ImageMetadata>;
  name: Ref<string>;
  // File-format header fields (e.g. NRRD key/value pairs) carried from the
  // reader; undefined when the source format has none. Consumers that know a
  // convention parse them (see `parseSegNrrdMetadata`).
  headerMetadata?: Map<string, string>;
};

export const defaultImageMetadata = (): ImageMetadata => ({
  name: NO_NAME,
  orientation: mat3.create(),
  lpsOrientation: defaultLPSDirections(),
  spacing: vec3.fromValues(1, 1, 1),
  origin: vec3.create(),
  dimensions: vec3.fromValues(1, 1, 1),
  worldBounds: [0, 1, 0, 1, 0, 1] as Bounds,
  worldToIndex: mat4.create(),
  indexToWorld: mat4.create(),
});

export function reactiveVtkImageMetadata(
  imageData: Ref<vtkImageData>,
  name: Ref<string>
) {
  const vtkMetadata: Ref<Omit<ImageMetadata, 'name'>> = ref(
    defaultImageMetadata()
  );

  const scope = effectScope();
  scope.run(() => {
    onVTKEvent(imageData, 'onModified', () => {});

    watchImmediate(imageData, () => {
      vtkMetadata.value = metadataFromVtkImageData(imageData.value);
    });
  });

  return {
    imageMetadata: computed(() => {
      return {
        ...vtkMetadata.value,
        name: name.value,
      };
    }),
    stop: () => scope.stop(),
  };
}

export abstract class BaseProgressiveImage<
  Events extends ProgressiveImageEvents = ProgressiveImageEvents,
> implements ProgressiveImage {
  public loading: Ref<boolean>;
  public readonly loaded: Readonly<Ref<boolean>>;
  public readonly thumbnailRevision = ref(0);
  public status: Ref<ProgressiveImageStatus>;
  public vtkImageData: Ref<vtkImageData>;
  public imageMetadata: Ref<ImageMetadata>;
  public name: Ref<string>;
  public headerMetadata?: Map<string, string>;
  protected readonly events = mitt<Events>();
  private cleanupListeners: () => void;

  constructor() {
    this.loading = ref(false);
    this.status = ref('incomplete');
    this.loaded = computed(
      () => !this.loading.value && this.status.value === 'complete'
    );
    this.vtkImageData = ref(vtkImageData.newInstance());
    this.imageMetadata = ref(defaultImageMetadata());
    this.name = ref(NO_NAME);

    const { imageMetadata, stop } = reactiveVtkImageMetadata(
      this.vtkImageData,
      this.name
    );
    this.imageMetadata = imageMetadata;

    this.cleanupListeners = () => {
      stop();
    };
  }

  getVtkImageData(): vtkImageData {
    return this.vtkImageData.value;
  }

  getImageMetadata(): ImageMetadata {
    return this.imageMetadata.value;
  }

  getStatus(): ProgressiveImageStatus {
    return this.status.value;
  }

  isLoading(): boolean {
    return this.loading.value;
  }

  isLoaded(): boolean {
    return this.loaded.value;
  }

  getName(): string {
    return this.name.value;
  }

  setName(name: string): void {
    this.name.value = name;
  }

  dispose() {
    this.cleanupListeners();
    this.events.all.clear();
  }

  getThumbnail(): Promise<string | undefined> {
    return Promise.resolve(undefined);
  }

  addEventListener<T extends keyof Events>(
    type: T,
    callback: (info: Events[T]) => void
  ) {
    this.events.on(type, callback);
  }

  removeEventListener<T extends keyof Events>(
    type: T,
    callback: (info: Events[T]) => void
  ) {
    this.events.off(type, callback);
  }

  protected setLoading(loading: boolean) {
    if (this.loading.value === loading) return;
    this.loading.value = loading;
    this.events.emit('loading', loading);
  }

  protected setStatus(status: ProgressiveImageStatus) {
    if (this.status.value === status) return;
    this.status.value = status;
    this.events.emit('status', status);
  }

  getInstances(): readonly Instance[] {
    return [];
  }

  abstract startLoad(): void;

  abstract stopLoad(): void;
}

export class LoadedVtkImage extends BaseProgressiveImage {
  constructor(data: vtkImageData, name: string) {
    super();

    this.setStatus('complete');
    this.vtkImageData.value = data;
    this.name.value = name;
  }

  dispose() {
    super.dispose();
    this.vtkImageData.value.delete();
  }

  startLoad(): void {
    // noop
  }

  stopLoad(): void {
    // noop
  }
}
