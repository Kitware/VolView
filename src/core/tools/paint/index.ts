import vtkLabelMap from '@/src/vtk/LabelMap';
import vtkPaintWidget from '@/src/vtk/PaintWidget';
import type { Vector2 } from '@kitware/vtk.js/types';
import { vec3 } from 'gl-matrix';
import { inPlaneAxes, sliceExtent } from '@/src/segmentation/geometry';
import type { BrushStencil } from './brush';
import EllipsePaintBrush, { ceilScaledDiameter } from './ellipse-brush';

export const ERASE_BRUSH_VALUE = 0;

// The brush and a stroke's growth box must anchor the stencil at the same pixel.
const stencilCenter = (size: readonly number[]) => [
  Math.floor((size[0] - 1) / 2),
  Math.floor((size[1] - 1) / 2),
];

export enum PaintMode {
  CirclePaint,
  Erase,
  Process,
  Eyedropper,
}

// Bounds the roundoff from dividing spacings, so a voxel center that sits
// exactly on the sphere counts as inside it.
const ROUNDOFF = 1e-9;

/**
 * The disc a sphere cuts at each whole-slice distance from its center, out to
 * the last slice it reaches. In plane the discs are as wide as the flat brush
 * and sit where it sits, so an even width puts the center between voxels.
 * Along the slice axis the center is on the stroke's slice. Voxels whose
 * centers lie inside the sphere are kept. Scales are voxels per size unit,
 * which makes distances physical.
 */
function sphereSliceStencils(
  diameter: number,
  scale: Vector2,
  sliceScale: number
) {
  const radius = diameter / 2;
  const size: [number, number] = [
    ceilScaledDiameter(diameter, scale[0]),
    ceilScaledDiameter(diameter, scale[1]),
  ];
  const reach = Math.floor(radius * sliceScale + ROUNDOFF);
  return Array.from({ length: reach + 1 }, (_, offset) => {
    const limit = radius ** 2 - (offset / sliceScale) ** 2 + ROUNDOFF;
    const pixels = new Uint8Array(size[0] * size[1]);
    pixels.forEach((_pixel, index) => {
      const u = ((index % size[0]) - (size[0] - 1) / 2) / scale[0];
      const v = (Math.floor(index / size[0]) - (size[1] - 1) / 2) / scale[1];
      pixels[index] = u * u + v * v <= limit ? 1 : 0;
    });
    return { pixels, size };
  });
}

export default class PaintTool {
  readonly factory: vtkPaintWidget;
  private mode: PaintMode;
  private brush: EllipsePaintBrush;
  private brushValue: number;
  private size = 1;
  private scale: Vector2 = [1, 1];
  private sliceScale = 1;
  private sphere = false;
  // Index is the distance in slices from the stroke's own slice.
  private sliceStencils: BrushStencil[] = [];

  constructor() {
    this.factory = vtkPaintWidget.newInstance();
    this.brush = new EllipsePaintBrush();
    this.brushValue = 1;
    this.mode = PaintMode.CirclePaint;
    this.updateStencils();
  }

  private updateStencils() {
    this.brush.setSize(this.size);
    this.brush.setScale(this.scale);
    this.sliceStencils = this.sphere
      ? sphereSliceStencils(this.size, this.scale, this.sliceScale)
      : [this.brush.getStencil()];
    // The outline shows the brush on the slice under the pointer.
    this.factory.getWidgetState().setStencil(this.sliceStencils[0]);
  }

  setBrushSize(size: number) {
    this.size = Math.max(0, size);
    this.updateStencils();
  }

  /**
   * @param scale in-plane voxels per size unit
   * @param sliceScale voxels per size unit along the slice axis, which only a
   * sphere reaches across
   */
  setBrushScale(scale: Vector2, sliceScale = 1) {
    this.scale = scale;
    this.sliceScale = sliceScale;
    this.updateStencils();
  }

  setSphere(sphere: boolean) {
    this.sphere = sphere;
    this.updateStencils();
  }

  // Slices beyond the sphere's reach get an empty stencil and paint nothing.
  private stencilAt(sliceOffset = 0): BrushStencil {
    return (
      this.sliceStencils[Math.abs(sliceOffset)] ?? {
        pixels: new Uint8Array(),
        size: [0, 0],
      }
    );
  }

  /** How many slices the brush reaches on each side of the stroke's slice. */
  sliceReach() {
    return this.sliceStencils.length - 1;
  }

  setMode(mode: PaintMode) {
    this.mode = mode;
  }

  setBrushValue(value: number) {
    this.brushValue = value;
  }

  /**
   * The index-space box a stroke can touch, in whatever space its points are
   * given in. Bounded storage has to be grown to cover the stroke before the
   * brush runs, and this states the region from the same stencil the brush
   * writes through.
   */
  strokeBounds(sliceAxis: 0 | 1 | 2, startPoint: vec3, endPoint?: vec3) {
    const round = (point: vec3) => [...point].map((value) => Math.round(value));
    const start = round(startPoint);
    const end = endPoint ? round(endPoint) : [...start];

    const { size } = this.sliceStencils[0];
    const center = stencilCenter(size);

    const extent = sliceExtent(
      sliceAxis,
      start[sliceAxis],
      (axis, planeIndex) => [
        Math.min(start[axis], end[axis]) - center[planeIndex],
        Math.max(start[axis], end[axis]) +
          size[planeIndex] -
          1 -
          center[planeIndex],
      ]
    );
    extent[sliceAxis * 2] -= this.sliceReach();
    extent[sliceAxis * 2 + 1] += this.sliceReach();
    return extent;
  }

  private strokeValue() {
    const inBrushingMode =
      this.mode === PaintMode.CirclePaint || this.mode === PaintMode.Erase;
    if (!inBrushingMode) return undefined;
    return this.mode === PaintMode.Erase ? ERASE_BRUSH_VALUE : this.brushValue;
  }

  /**
   * Adds paint to a labelmap.
   *
   * If endPoint is specified, then linearly interpolates the brush
   * from the start to the end.
   *
   * Assumption: startPoint and endPoint are on the same slice axis.
   *
   * Points are stated in whatever index space the caller walks in, and
   * `origin` says where the labelmap's own first voxel sits in it. The line
   * between two samples is walked by accumulating fractional steps and
   * rounding, so the answer depends on where the walk starts: a bounded mask
   * whose points were shifted into its own frame would round a step the other
   * way and paint a different voxel than the same stroke on another mask.
   *
   * @param labelmap paint in this labelmap
   * @param sliceAxis Which index-space axis to paint on (0, 1, or 2).
   * @param startPoint start point
   * @param options.endPoint ending point (optional)
   * @param options.shouldPaint whether to write a voxel, given its offset in
   * the labelmap and its point in the points' own space
   * @param options.origin the labelmap's first voxel, in the points' own space
   * @param options.sliceOffset how many slices the points sit from the
   * stroke's own slice, which picks the disc a sphere cuts there
   */
  paintLabelmap(
    labelmap: vtkLabelMap,
    sliceAxis: 0 | 1 | 2,
    startPoint: vec3,
    {
      endPoint,
      shouldPaint = () => true,
      origin = [0, 0, 0],
      sliceOffset,
    }: {
      endPoint?: vec3;
      shouldPaint?: (offset: number, point: number[]) => boolean;
      origin?: readonly [number, number, number];
      sliceOffset?: number;
    } = {}
  ) {
    const brushValue = this.strokeValue();
    if (brushValue === undefined) return;

    const stencil = this.stencilAt(sliceOffset);

    const start = [
      // transforms + floating point errors can make zero values occasionally
      // turn into really tiny negative values
      ...startPoint.map((val) => Math.round(val)),
    ];
    // Assumption: startPoint and endPoint are on the same slice axis.
    const ijkSlice = start[sliceAxis];
    start.splice(sliceAxis, 1);

    let end = [...start];
    if (endPoint) {
      end = [...endPoint.map((val) => Math.round(val))];
      end.splice(sliceAxis, 1);
    }

    let changed = false;
    const labelmapPixels = labelmap.getPointData().getScalars().getData();
    const labelmapDims = labelmap.getDimensions();
    const jStride = labelmapDims[0];
    const kStride = labelmapDims[0] * labelmapDims[1];
    const [originI, originJ, originK] = origin;

    const isInBounds = (point: number[]) =>
      point[0] >= originI &&
      point[1] >= originJ &&
      point[2] >= originK &&
      point[0] < originI + labelmapDims[0] &&
      point[1] < originJ + labelmapDims[1] &&
      point[2] < originK + labelmapDims[2];

    const { pixels, size } = stencil;
    const [centerX, centerY] = stencilCenter(size);

    const point1 = [...start];
    const point2 = [...end];
    const rounded = [0, 0, 0];
    rounded[sliceAxis] = ijkSlice;
    // The two in-plane axes, in the order the line's points state them.
    const [axisU, axisV] = inPlaneAxes(sliceAxis);
    const curPoint: number[] = [0, 0];
    const minU = Math.max(origin[axisU], Math.min(start[0], end[0]) - centerX);
    const minV = Math.max(origin[axisV], Math.min(start[1], end[1]) - centerY);
    const maxU = Math.min(
      origin[axisU] + labelmapDims[axisU] - 1,
      Math.max(start[0], end[0]) + size[0] - 1 - centerX
    );
    const maxV = Math.min(
      origin[axisV] + labelmapDims[axisV] - 1,
      Math.max(start[1], end[1]) + size[1] - 1 - centerY
    );
    const visitedWidth = Math.max(0, maxU - minU + 1);
    // Neighboring stencil lines revisit voxels; each is claimed only once.
    const visited = new Uint8Array(visitedWidth * Math.max(0, maxV - minV + 1));

    const paintVoxel = () => {
      if (!isInBounds(rounded)) return;
      const visitOffset =
        rounded[axisU] - minU + (rounded[axisV] - minV) * visitedWidth;
      if (visited[visitOffset]) return;
      visited[visitOffset] = 1;
      const offset =
        rounded[0] -
        originI +
        (rounded[1] - originJ) * jStride +
        (rounded[2] - originK) * kStride;
      if (
        shouldPaint(offset, rounded) &&
        labelmapPixels[offset] !== brushValue
      ) {
        labelmapPixels[offset] = brushValue;
        changed = true;
      }
    };

    const paintLine = () => {
      const dx = point2[0] - point1[0];
      const dy = point2[1] - point1[1];
      let steps = Math.abs(Math.abs(dx) > Math.abs(dy) ? dx : dy);
      const incX = dx / steps;
      const incY = dy / steps;
      [curPoint[0], curPoint[1]] = point1;
      while (steps-- >= 0) {
        rounded[axisU] = Math.round(curPoint[0]);
        rounded[axisV] = Math.round(curPoint[1]);

        paintVoxel();

        curPoint[0] += incX;
        curPoint[1] += incY;
      }
    };
    for (let y = 0; y < size[1]; y++) {
      const ydelta = y - centerY;
      const yoffset = y * size[0];
      for (let x = 0; x < size[0]; x++) {
        const xdelta = x - centerX;
        const pixelOffset = yoffset + x;
        if (pixels[pixelOffset]) {
          point1[0] = start[0] + xdelta;
          point1[1] = start[1] + ydelta;
          point2[0] = end[0] + xdelta;
          point2[1] = end[1] + ydelta;
          paintLine();
        }
      }
    }

    if (changed) labelmap.modified();
  }
}
