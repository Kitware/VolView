import type { DicomDataset } from '../metadata/dicomDataset';
import { datasetNumber } from '../metadata/datasetAccess';
import { Tags } from '../metadata/dicomTags';
import {
  orientationSkew,
  readGeometryFacts,
  sliceNormalOf,
} from '../collections/instanceFacts';
import type { Reconstruction } from '../collections/reconstructVolume';
import { storageDirection } from '../collections/multiframeGeometry';
import { readPixelSpacing } from '../metadata/spatialMetadata';
import {
  frameNumber,
  getFrameTag,
  perFrameGroups,
} from '../metadata/functionalGroups';
import { frameCount } from '../pixels/pixelDecoder';
import { nmGeometry } from './nmGeometry';
import { readNmReconstruction } from '../metadata/nmReconstruction';
import {
  decodedSamplesPerPixel,
  getVolumeBufferType,
  instancePixelFormats,
  paletteSampleBits,
  understatedBits,
  type VolumeSource,
} from './pixelFormat';
import { applyUltrasoundSpacing } from './ultrasoundSpacing';
import { cachedBy, dicomNumberParts } from '../utils';
import { EXPLICIT_VR_BIG_ENDIAN } from '../metadata/dicomLayout';
import { modalityLutWarnings } from '../metadata/modalityLut';
import { paletteWarnings } from '../pixels/palette';

export type { VolumeSource };

const isPositiveFiniteNumber = (value: number) =>
  Number.isFinite(value) && value > 0;

function bitDepthWarnings(sources: readonly VolumeSource[]) {
  const understated = sources
    .map(understatedBits)
    .find((bits) => bits !== undefined);
  if (understated === undefined) return [];
  const { stored, allocated } = understated;
  return [
    [
      'JPEG 2000 bit depth',
      `The JPEG 2000 pixel data declares ${stored} bits stored of ${allocated} allocated. ` +
        `Its codestream may hold more bits than that, so pixel values are read at the ` +
        `codestream's precision, up to ${allocated} bits.`,
    ] as const,
  ];
}

// A squared member shares the planner's orientation bucket with square ones.
function skewWarnings(sources: readonly VolumeSource[]) {
  const degrees = Math.max(
    0,
    ...sources.map(({ dataset }) => orientationSkew(dataset) ?? 0)
  );
  if (degrees === 0) return [];
  return [
    [
      'Skewed slice orientation',
      `Image Orientation (Patient) puts the row and column ${Number(degrees.toPrecision(2))} degrees off square. ` +
        'The column was squared to the row, so in-plane placement may be off by that angle.',
    ] as const,
  ];
}

function nmStackWarnings(sources: readonly VolumeSource[]) {
  const nm =
    sources.length === 1 ? readNmReconstruction(sources[0].dataset) : undefined;
  if (nm === undefined || !('error' in nm)) return [];
  return [
    [
      'NM frames shown as a stack',
      `${nm.error}. Frames are stacked in file order without detector placement.`,
    ] as const,
  ];
}

// The tables a member decodes through: its palette, else the Modality LUT of
// a grayscale member. Kept per member, as each import plans the series again.
const memberLookupWarnings = cachedBy(
  ({ dataset, transferSyntaxUid }: VolumeSource) => {
    const littleEndian = transferSyntaxUid !== EXPLICIT_VR_BIG_ENDIAN;
    if (paletteSampleBits(dataset) !== undefined)
      return paletteWarnings(dataset, littleEndian);
    return datasetNumber(dataset, Tags.SamplesPerPixel, 1) > 1
      ? []
      : modalityLutWarnings(dataset, littleEndian);
  }
);

// The first member whose tables need a warning speaks for the volume.
const lookupWarnings = (sources: readonly VolumeSource[]) =>
  sources.map(memberLookupWarnings).find((warnings) => warnings.length > 0) ??
  [];

// An NM instance places its frames by its detector; the planner already
// placed every other instance's frames.
const detectorGeometry = (sources: readonly VolumeSource[]) =>
  sources.length === 1 ? nmGeometry(sources[0].dataset) : undefined;

function allocationDirection(
  orientation: number[] | undefined,
  frameDirection?: number[]
) {
  const normal = frameDirection ?? sliceNormalOf(orientation);
  return orientation && normal ? [...orientation, ...normal] : undefined;
}

// Members fill slices in planned order, which for a concatenation is stored
// frame order and may run against the slice normal.
const lastFramePosition = (sources: readonly VolumeSource[]) => {
  const { dataset } = sources[sources.length - 1];
  return readGeometryFacts(dataset, frameCount(dataset) - 1).position;
};

function allocationGeometry(
  sources: readonly VolumeSource[],
  orientation: number[] | undefined,
  reconstruction: Reconstruction
) {
  const { dataset } = sources[0];
  const detector = detectorGeometry(sources);
  const geometry = detector ?? readGeometryFacts(dataset);
  const effectiveOrientation = orientation ?? geometry.orientation;
  return {
    ...geometry,
    reconstruction: detector?.reconstruction ?? reconstruction,
    direction: allocationDirection(
      effectiveOrientation,
      detector?.direction ??
        storageDirection(
          effectiveOrientation,
          geometry.position,
          lastFramePosition(sources)
        )
    ),
  };
}

function allocationShape(sources: readonly VolumeSource[]) {
  const { dataset } = sources[0];
  const frames = sources.map((source) => frameCount(source.dataset));
  return {
    rows: datasetNumber(dataset, Tags.Rows, 0),
    columns: datasetNumber(dataset, Tags.Columns, 0),
    samplesPerPixel: decodedSamplesPerPixel(dataset),
    slices: frames.reduce((sum, count) => sum + count, 0),
    /** The first slice each member fills; its frames follow on from there. */
    firstSlices: frames.reduce<number[]>((firsts, _count, member) => {
      firsts.push(member === 0 ? 0 : firsts[member - 1] + frames[member - 1]);
      return firsts;
    }, []),
  };
}

const declaredSpacing = (dataset: DicomDataset, tag: string) => {
  const value = frameNumber(dataset, tag);
  return isPositiveFiniteNumber(value) ? value : undefined;
};

// SliceThickness is only a stand-in for the gap: it can differ from it, but
// many enhanced OCT files declare nothing else.
const declaredSliceSpacing = (dataset: DicomDataset) =>
  declaredSpacing(dataset, Tags.SpacingBetweenSlices) ??
  declaredSpacing(dataset, Tags.SliceThickness) ??
  1;

// The planner already warns about every other irregular stack and about the
// frames of one instance.
const unplacedFiles = (
  sources: readonly VolumeSource[],
  reconstruction: Reconstruction
) =>
  reconstruction.kind === 'irregular' &&
  reconstruction.reason === 'unreadable-geometry' &&
  reconstruction.sliceSpacing === undefined &&
  sources.length > 1 &&
  sources.every(({ dataset }) => frameCount(dataset) === 1);

function assumedSpacingWarnings(
  sources: readonly VolumeSource[],
  reconstruction: Reconstruction,
  sliceDeclared: boolean
) {
  if (!unplacedFiles(sources, reconstruction) || sliceDeclared) return [];
  const thickness = declaredSpacing(sources[0].dataset, Tags.SliceThickness);
  const assumed =
    thickness === undefined
      ? '1 mm apart'
      : `${thickness} mm apart, their Slice Thickness`;
  return [
    [
      'Slice spacing assumed',
      `The slices carry no position or Spacing Between Slices, so they were placed ${assumed}. ` +
        'Distances along the slice axis may be wrong.',
    ] as const,
  ];
}

const near = (a: number, b: number) => Math.abs(a - b) <= 1e-5;

/**
 * One of `length` components every frame declares alike; NaN when any frame
 * lacks or contradicts it. With `leading`, a frame may state more values than
 * `length` and only the leading ones are read.
 */
function framesAgree(
  dataset: DicomDataset,
  tag: string,
  component: number,
  { length, leading = false }: { length: number; leading?: boolean }
) {
  const values = Array.from(
    { length: Math.max(1, perFrameGroups(dataset).length) },
    (_, frame) => {
      const parts = dicomNumberParts(
        getFrameTag(dataset, tag, frame),
        leading ? length : undefined
      );
      return parts.length === length ? parts[component] : NaN;
    }
  );
  return values.every((value) => value > 0 && near(value, values[0]))
    ? values[0]
    : NaN;
}

// An axis is declared when every frame of every member states the spacing it
// was given; the stand-ins (one PixelSpacing value, Slice Thickness, 1 mm) are not.
function declaredAxes(
  sources: readonly VolumeSource[],
  reconstruction: Reconstruction,
  spacing: number[]
) {
  const pixelAxis = (axis: number) =>
    sources.every(({ dataset }) =>
      near(
        // Like readPixelSpacing, which reads the first two values.
        framesAgree(dataset, Tags.PixelSpacing, 1 - axis, {
          length: 2,
          leading: true,
        }),
        spacing[axis]
      )
    );
  const slice =
    reconstruction.sliceSpacing ??
    framesAgree(sources[0].dataset, Tags.SpacingBetweenSlices, 0, {
      length: 1,
    });
  return [pixelAxis(0), pixelAxis(1), near(slice, spacing[2])];
}

function allocationSpacing(
  sources: readonly VolumeSource[],
  { reconstruction }: ReturnType<typeof allocationGeometry>
) {
  const { dataset } = sources[0];
  const sliceSpacing = reconstruction.sliceSpacing ?? 0;
  const z = isPositiveFiniteNumber(sliceSpacing)
    ? sliceSpacing
    : declaredSliceSpacing(dataset);
  const spacing = [...readPixelSpacing(dataset), z];
  return {
    spacing,
    spacingDeclared: declaredAxes(sources, reconstruction, spacing),
  };
}

/**
 * Shape, placement and element type of the volume these ordered members fill.
 * `origin` and `direction` are undefined where the headers cannot place the image.
 */
export function volumeLayout(
  sources: readonly VolumeSource[],
  orientation: number[] | undefined,
  reconstruction: Reconstruction
) {
  if (sources.length === 0)
    throw new Error('Cannot allocate an image from zero instances');
  const shape = allocationShape(sources);
  const geometry = allocationGeometry(sources, orientation, reconstruction);
  return {
    ...shape,
    origin: geometry.position,
    direction: geometry.direction,
    reconstruction: geometry.reconstruction,
    ...allocationSpacing(sources, geometry),
    bufferType: getVolumeBufferType(sources.flatMap(instancePixelFormats)),
  };
}

/** Lays out the planned members of an image collection, with allocation warnings. */
export function planVolumeAllocation(
  sources: readonly VolumeSource[],
  orientation: number[] | undefined,
  reconstruction: Reconstruction
) {
  const layout = volumeLayout(sources, orientation, reconstruction);
  const ultrasound = applyUltrasoundSpacing(layout, sources);
  return {
    layout: {
      ...layout,
      spacing: ultrasound.spacing,
      spacingDeclared: ultrasound.spacingDeclared,
    },
    warnings: [
      ...ultrasound.warnings,
      ...bitDepthWarnings(sources),
      ...lookupWarnings(sources),
      ...nmStackWarnings(sources),
      ...skewWarnings(sources),
      ...assumedSpacingWarnings(
        sources,
        reconstruction,
        layout.spacingDeclared[2]
      ),
    ],
  };
}
