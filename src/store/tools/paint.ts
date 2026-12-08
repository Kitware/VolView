import { useSegmentationEditsStore } from '@/src/segmentation/editing/coordinator';
import type { Vector2, Vector3 } from '@kitware/vtk.js/types';
import { useCurrentImage } from '@/src/composables/useCurrentImage';
import type { Manifest, StateFile } from '@/src/io/state-file/schema';
import type { Maybe } from '@/src/types';
import { useImageStatsStore } from '@/src/store/image-stats';
import { SEGMENT_VALUE } from '@/src/segmentation/masks/labelValue';
import { confineWrites } from '@/src/segmentation/masks/writeRegion';
import { computed, ref, unref, watch, watchEffect } from 'vue';
import { watchImmediate } from '@vueuse/core';
import { vec3 } from 'gl-matrix';
import type vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import { defineStore } from 'pinia';
import { PaintMode } from '@/src/core/tools/paint';
import { computeEffectiveView } from '@/src/core/views/effectiveView';
import { worldPointToIndex } from '@/src/utils/imageSpace';
import {
  clipExtent,
  fullExtent,
  isEmptyExtent,
} from '@/src/segmentation/geometry';
import { Tools } from './types';
import { useSegmentStore } from '@/src/segmentation/segments';
import { useSegmentationStore } from '@/src/segmentation/store';
import useViewSliceStore from '../view-configs/slicing';
import { useViewStore } from '../views';
import { useViewCameraStore } from '../view-configs/camera';
import { useImageCacheStore } from '../image-cache';

const DEFAULT_BRUSH_SIZE = 4;
const getBrushSizeLimit = (dimensions: Iterable<number>) =>
  Math.max(1, Math.ceil(Math.max(...dimensions) / 10));

// Growing a mask copies the whole of it, so a stroke that has to grow it asks
// for room beyond its footprint and the samples that follow grow nothing.
const STROKE_GROWTH_PADDING = 16;

/** First and last slice a stroke fills along its axis, both included. */
type SliceRange = readonly [number, number];

function onSlice(point: vec3, axis: 0 | 1 | 2, slice: number): vec3;
function onSlice(
  point: vec3 | undefined,
  axis: 0 | 1 | 2,
  slice: number
): vec3 | undefined;
function onSlice(point: vec3 | undefined, axis: 0 | 1 | 2, slice: number) {
  if (!point) return undefined;
  const moved = vec3.clone(point);
  moved[axis] = slice;
  return moved;
}
const DEFAULT_THRESHOLD_RANGE: Vector2 = [
  Number.NEGATIVE_INFINITY,
  Number.POSITIVE_INFINITY,
];

export const usePaintToolStore = defineStore('paint', () => {
  type _This = ReturnType<typeof usePaintToolStore>;

  const activeMode = ref(PaintMode.CirclePaint);
  const modeBeforeProcess = ref(PaintMode.CirclePaint);
  const processControlsOpen = ref(false);
  const brushSize = ref(DEFAULT_BRUSH_SIZE);
  const strokePoints = ref<vec3[]>([]);
  const isActive = ref(false);
  const thresholdRange = ref<Vector2>([...DEFAULT_THRESHOLD_RANGE]);
  const crossPlaneSync = ref(false);
  const sphereBrush = ref(false);
  const paintPosition = ref<Vector3>([0, 0, 0]);
  const activePaintViewID = ref<Maybe<string>>(null);
  // Masks strokes wrote or cleared, checked for emptiness when a stroke ends
  // rather than per sample. A stroke that never ended leaves them to the next.
  const strokeSegmentIds = new Set<string>();

  const { currentImageID, currentImageData, currentImageMetadata } =
    useCurrentImage('global');
  const imageStatsStore = useImageStatsStore();
  const viewSliceStore = useViewSliceStore();
  const viewStore = useViewStore();
  const viewCameraStore = useViewCameraStore();

  const brushSizeMax = computed(() =>
    getBrushSizeLimit(currentImageMetadata.value.dimensions)
  );

  watchEffect(() => {
    if (currentImageData.value && brushSize.value > brushSizeMax.value) {
      brushSize.value = brushSizeMax.value;
    }
  });

  function getWidgetFactory(this: _This) {
    return this.$paint.factory;
  }

  const segmentationStore = useSegmentationStore();

  const isPaintingModeActive = computed(
    () =>
      activeMode.value === PaintMode.CirclePaint ||
      activeMode.value === PaintMode.Erase ||
      activeMode.value === PaintMode.Eyedropper
  );
  const activePaintMode = computed(() =>
    isPaintingModeActive.value ? activeMode.value : modeBeforeProcess.value
  );

  const currentViewIDs = computed(() => {
    const imageID = unref(currentImageID);
    if (imageID) {
      return viewStore.viewIDs.filter(
        (viewID) => !!viewSliceStore.getConfig(viewID, imageID)
      );
    }
    return [];
  });

  // --- actions --- //

  /**
   * Sets the painting mode.
   * @param mode
   */
  function setMode(this: _This, mode: PaintMode) {
    activeMode.value = mode;
    if (mode === PaintMode.Process) {
      processControlsOpen.value = true;
    } else {
      modeBeforeProcess.value = mode;
    }
    this.$paint.setMode(mode);
  }

  function setProcessControlsOpen(open: boolean) {
    processControlsOpen.value = open;
  }

  function enterProcessMode(this: _This) {
    if (activeMode.value !== PaintMode.Process) {
      modeBeforeProcess.value = activeMode.value;
    }
    activeMode.value = PaintMode.Process;
    processControlsOpen.value = true;
    this.$paint.setMode(PaintMode.Process);
  }

  function restoreModeAfterProcess(this: _This) {
    if (activeMode.value !== PaintMode.Process) return;
    activeMode.value = modeBeforeProcess.value;
    this.$paint.setMode(modeBeforeProcess.value);
  }

  /**
   * The mask this stroke writes into. It is allocated for a stroke that
   * writes voxels; an erase takes what is already there, so it resolves nothing
   * into existence and refuses when there is nothing stored to take from.
   */
  function resolveStrokeTarget(imageID: string, allocate: boolean) {
    if (![PaintMode.CirclePaint, PaintMode.Erase].includes(activeMode.value))
      return undefined;
    const segmentId = allocate
      ? segmentationStore.resolveEditTarget(imageID)
      : segmentationStore.findEditTarget(imageID);
    if (!segmentId) return undefined;
    if (allocate) segmentationStore.materializeMask(segmentId);

    return {
      segmentId,
      voxels: segmentationStore.maskVoxels(segmentId),
    };
  }

  /**
   * Sets the brush size
   * @param this
   * @param size
   */
  function setBrushSize(this: _This, size: number) {
    const max = currentImageData.value
      ? brushSizeMax.value
      : Number.POSITIVE_INFINITY;
    const nextSize = Math.max(1, Math.min(max, Math.round(size)));
    // Preserve the hovered image's cap; inactive tools still initialize the stencil.
    if (isActive.value && nextSize === brushSize.value) return;
    brushSize.value = nextSize;
    this.$paint.setBrushSize(nextSize);
  }

  function selectSegmentAt(
    worldPoint: vec3,
    imageID: string,
    axisIndex: 0 | 1 | 2,
    // An En face view samples its slab, and only the segments its own eyes show.
    view: { slices?: SliceRange; shows?: (segmentId: string) => boolean } = {}
  ) {
    const parent = useImageCacheStore().getVtkImageData(imageID);
    if (!parent) return;
    // Masks share the parent grid, so one parent index addresses every mask.
    const index = [...worldPointToIndex(parent, worldPoint)].map(Math.round);
    const [first, last] = view.slices ?? [index[axisIndex], index[axisIndex]];
    const registry = useSegmentStore().segments;
    // The eyedropper takes the first visible segment covering the point, or
    // the En face slab column under it, including locked segments.
    for (let slice = first; slice <= last; slice++) {
      const [i, j, k] = index.map((value, axis) =>
        axis === axisIndex ? slice : value
      );
      const hit = segmentationStore
        .segmentsAt(imageID, i, j, k)
        .find(
          (segmentId) =>
            registry.appearanceOf(segmentId).visible &&
            (view.shows?.(segmentId) ?? true)
        );
      if (hit) {
        registry.selectSegment(hit);
        return;
      }
    }
  }

  let strokeSlices: SliceRange | undefined;

  /**
   * The latest step of the stroke and the parent voxels it can touch, or
   * nothing when it touches none.
   */
  function latestStrokeStep(
    this: _This,
    axisIndex: 0 | 1 | 2,
    parentImage: vtkImageData
  ) {
    const lastIndex = strokePoints.value.length - 1;
    if (lastIndex < 0) return undefined;

    // The stroke is stated in PARENT index space: a bounded mask's own origin
    // moves as it grows, so its indices are not a fixed frame to state it in.
    const lastIndexPoint = worldPointToIndex(
      parentImage,
      strokePoints.value[lastIndex]
    );
    const prevIndexPoint =
      lastIndex >= 1
        ? worldPointToIndex(parentImage, strokePoints.value[lastIndex - 1])
        : undefined;

    const bounds = this.$paint.strokeBounds(
      axisIndex,
      lastIndexPoint,
      prevIndexPoint
    );
    if (strokeSlices)
      [bounds[axisIndex * 2], bounds[axisIndex * 2 + 1]] = strokeSlices;
    const strokeExtent = clipExtent(
      bounds,
      fullExtent(parentImage.getDimensions())
    );
    // A press beside the image covers no voxel, so it must mint nothing.
    if (isEmptyExtent(strokeExtent)) return undefined;
    return { lastIndexPoint, prevIndexPoint, strokeExtent };
  }

  function doPaintStroke(this: _This, axisIndex: 0 | 1 | 2, imageID: string) {
    // Asked before anything else: cancelling a preview and resolving the target
    // (which can mint a segment) are both side effects a refused stroke must
    // not have.
    if (segmentationStore.editTargetLocked(imageID)) return;

    const parentImage = useImageCacheStore().getVtkImageData(imageID);
    if (!parentImage) return;
    const step = latestStrokeStep.call(this, axisIndex, parentImage);
    if (!step) return;
    const { lastIndexPoint, prevIndexPoint, strokeExtent } = step;
    const strokeSlice = Math.round(lastIndexPoint[axisIndex]);

    useSegmentationEditsStore().beforeEdit();
    const erasing = activeMode.value === PaintMode.Erase;
    const target = resolveStrokeTarget(imageID, !erasing);
    if (!target) return;

    const { voxels, segmentId } = target;
    const underlyingImagePixels = parentImage
      .getPointData()
      .getScalars()
      .getData();

    // Growth happens first, and nothing grows once the buffers below are read.
    if (!erasing) {
      voxels.ensureContains(strokeExtent, STROKE_GROWTH_PADDING);
    }

    const { extent } = voxels.binding()!;

    // Resolved once per stroke: the claim below is made for every voxel the
    // brush touches. A stroke is aimed at a place, so it takes the voxel from
    // an unlocked neighbor.
    const claimVoxel = erasing
      ? undefined
      : segmentationStore.voxelClaim(segmentId, 'aimed', strokeExtent);
    const parentDimensions = parentImage.getDimensions();
    const rowStride = parentDimensions[0];
    const sliceStride = parentDimensions[0] * parentDimensions[1];
    const maskData = voxels.scalars();
    const [minThreshold, maxThreshold] = thresholdRange.value;

    // The brush walks the PARENT grid and hands its points back in it, so the
    // parent pixel under a voxel is a plain offset. Read a component at a
    // time: the callback below runs for every voxel the brush touches, and a
    // triple per voxel is an allocation per voxel.
    const parentOffset = (point: number[]) =>
      point[0] + point[1] * rowStride + point[2] * sliceStride;

    const shouldPaint = (offset: number, point: number[]) => {
      // Erase clears the active segment only.
      if (erasing && maskData[offset] !== SEGMENT_VALUE) return false;

      const pixValue = underlyingImagePixels[parentOffset(point)];
      if (!(minThreshold <= pixValue && pixValue <= maxThreshold)) return false;

      // Asked last: the claim clears the voxel from neighbors, so it runs
      // only for a voxel that is about to be written.
      return claimVoxel?.claim(point[0], point[1], point[2]) ?? true;
    };

    // The brush and the voxels it takes from neighbors stay inside the stroke.
    confineWrites(strokeExtent, () => {
      try {
        // The clipped extent holds the slices this stroke fills along its axis.
        for (
          let slice = strokeExtent[axisIndex * 2];
          slice <= strokeExtent[axisIndex * 2 + 1];
          slice++
        )
          this.$paint.paintLabelmap(
            voxels.image(),
            axisIndex,
            onSlice(lastIndexPoint, axisIndex, slice),
            {
              endPoint: onSlice(prevIndexPoint, axisIndex, slice),
              // Where this mask's buffer sits on the parent grid the points are in.
              origin: [extent[0], extent[2], extent[4]],
              shouldPaint,
              // A slab already fills its slices, so a sphere cuts nothing there.
              sliceOffset: strokeSlices ? 0 : slice - strokeSlice,
            }
          );
      } finally {
        strokeSegmentIds.add(segmentId);
        claimVoxel
          ?.finish()
          .forEach((cleared) => strokeSegmentIds.add(cleared));
      }
    });
  }

  /**
   * Fits the brush to the view under the pointer. A view showing several
   * slices at once, such as an En face slab, gives the range its strokes fill.
   */
  function setSliceAxis(
    this: _This,
    axisIndex: 0 | 1 | 2,
    imageID: string,
    slices?: SliceRange
  ) {
    strokeSlices = slices;
    const imageData = useImageCacheStore().getVtkImageData(imageID);
    if (!imageData) return;

    const spacing = imageData.getSpacing().map(Math.abs);
    // One size unit follows the same voxel spacing in every slice plane.
    const finestSpacing = Math.min(...spacing);
    const sliceScale = finestSpacing / spacing[axisIndex];
    spacing.splice(axisIndex, 1);
    const scale: Vector2 = [
      finestSpacing / spacing[0],
      finestSpacing / spacing[1],
    ];
    const max = getBrushSizeLimit(imageData.getDimensions());
    if (imageID === currentImageID.value && this.brushSize > max) {
      this.setBrushSize(max);
    }
    this.$paint.setBrushSize(Math.min(this.brushSize, max));
    this.$paint.setBrushScale(scale, sliceScale);
    this.$paint.setSphere(sphereBrush.value);
  }

  function startStroke(
    this: _This,
    worldPoint: vec3,
    axisIndex: 0 | 1 | 2,
    imageID: string
  ) {
    strokePoints.value = [vec3.clone(worldPoint)];
    doPaintStroke.call(this, axisIndex, imageID);
  }

  function placeStrokePoint(
    this: _This,
    worldPoint: vec3,
    axisIndex: 0 | 1 | 2,
    imageID: string
  ) {
    strokePoints.value.push(worldPoint);
    doPaintStroke.call(this, axisIndex, imageID);
  }

  function endStroke(
    this: _This,
    worldPoint: vec3,
    axisIndex: 0 | 1 | 2,
    imageID: string
  ) {
    strokePoints.value.push(worldPoint);
    try {
      doPaintStroke.call(this, axisIndex, imageID);
    } finally {
      const touched = [...strokeSegmentIds];
      strokeSegmentIds.clear();
      segmentationStore.deleteEmptyMasks(touched);
    }
  }

  const currentImageStats = computed(() => {
    if (!currentImageID.value) return null;
    return imageStatsStore.stats[currentImageID.value];
  });

  function resetThresholdRange(imageID: Maybe<string>) {
    if (imageID) {
      const stats = imageStatsStore.stats[imageID];
      if (stats) {
        thresholdRange.value = [stats.scalarMin, stats.scalarMax];
      } else {
        thresholdRange.value = [...DEFAULT_THRESHOLD_RANGE];
      }
    }
  }

  watchImmediate([currentImageID, currentImageStats], ([id]) => {
    resetThresholdRange(id);
  });

  // --- setup and teardown --- //

  function activateTool(this: _This) {
    if (!currentImageID.value) {
      return false;
    }
    // Selecting the tool configures the widget and nothing else. Storage is
    // allocated by the first stroke, so picking up the brush and putting it
    // down again leaves the image untouched.
    this.setBrushSize(this.brushSize);
    this.$paint.setBrushValue(SEGMENT_VALUE);

    isActive.value = true;
    return true;
  }

  function deactivateTool() {
    isActive.value = false;
  }

  function setThresholdRange(this: _This, range: Vector2) {
    thresholdRange.value = range;
  }

  function setCrossPlaneSync(enabled: boolean) {
    crossPlaneSync.value = enabled;
  }

  function setSphereBrush(enabled: boolean) {
    sphereBrush.value = enabled;
  }

  watch(paintPosition, (worldPosition) => {
    if (!crossPlaneSync.value || !isActive.value) return;

    const imageID = unref(currentImageID);
    const metadata = unref(currentImageMetadata);
    if (!imageID || !metadata?.lpsOrientation || !metadata?.worldToIndex)
      return;

    const { lpsOrientation, worldToIndex } = metadata;
    const indexPos = vec3.create();
    vec3.transformMat4(indexPos, worldPosition, worldToIndex);

    currentViewIDs.value.forEach((viewID) => {
      const sliceConfig = viewSliceStore.getConfig(viewID, imageID);
      if (!sliceConfig) return;

      // Get view to determine axis direction
      const view = viewStore.getView(viewID);
      if (!view || view.type !== '2D') return;

      const effective = computeEffectiveView(view, imageID);
      if (effective.kind !== 'volume2D') return;

      // Update slice position
      const index = lpsOrientation[effective.axis];
      const slice = Math.round(indexPos[index]);
      if (slice !== sliceConfig.slice) {
        viewSliceStore.updateConfig(viewID, imageID, { slice });
      }

      // Center camera on paint position (skip active view)
      if (activePaintViewID.value && viewID === activePaintViewID.value) {
        return;
      }
      viewCameraStore.updateConfig(viewID, imageID, {
        focalPoint: worldPosition,
      });
    });
  });

  function updatePaintPosition(worldPosition: Vector3, activeViewID?: string) {
    paintPosition.value = worldPosition;
    activePaintViewID.value = activeViewID;
  }

  function serialize(state: StateFile) {
    const paint = state.manifest.tools?.paint;
    if (!paint) return;

    paint.brushSize = brushSize.value;
    paint.crossPlaneSync = crossPlaneSync.value;
    paint.sphereBrush = sphereBrush.value;
  }

  // The selected segment is restored with its image's segment set, before any
  // tool deserializes.
  function deserialize(this: _This, manifest: Manifest) {
    const paint = manifest.tools?.paint;
    if (!paint) return;

    if (paint.brushSize !== undefined) {
      setBrushSize.call(this, paint.brushSize);
    }
    isActive.value = manifest.tools?.current === Tools.Paint;
    setCrossPlaneSync(paint.crossPlaneSync ?? false);
    setSphereBrush(paint.sphereBrush ?? false);
  }

  return {
    activeMode,
    activePaintMode,
    processControlsOpen,
    brushSize,
    brushSizeMax,
    strokePoints,
    isActive,
    isPaintingModeActive,
    thresholdRange,
    crossPlaneSync,
    sphereBrush,

    getWidgetFactory,

    activateTool,
    deactivateTool,

    setMode,
    setProcessControlsOpen,
    enterProcessMode,
    restoreModeAfterProcess,
    setBrushSize,
    setSliceAxis,
    setThresholdRange,
    setCrossPlaneSync,
    setSphereBrush,
    updatePaintPosition,
    selectSegmentAt,
    startStroke,
    placeStrokePoint,
    endStroke,
    serialize,
    deserialize,
  };
});
