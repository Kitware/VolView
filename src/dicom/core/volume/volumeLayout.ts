import type { DicomDataset } from '../metadata/dicomDataset';
import type { Instance } from '../instance/readInstance';
import { getDatasetTag } from '../metadata/datasetAccess';
import { Tags } from '../metadata/dicomTags';
import {
  orientationSkew,
  readGeometryFacts,
  sliceNormalOf,
} from '../collections/instanceFacts';
import type { Reconstruction } from '../collections/reconstructVolume';
import { storageDirection } from '../collections/multiframeGeometry';
import { readPixelSpacing } from '../metadata/spatialMetadata';
import { getFrameText } from '../metadata/functionalGroups';
import { frameCount } from '../pixels/pixelDecoder';
import { JPEG_2000_SYNTAXES } from '../pixels/decoderTable';
import { numberOr } from '../utils';
import { nmGeometry } from './nmGeometry';
import { readNmReconstruction } from '../metadata/nmReconstruction';
import {
  getVolumeBufferType,
  instancePixelFormats,
  paletteSampleBits,
} from './pixelFormat';
import { applyUltrasoundSpacing } from './ultrasoundSpacing';

/** What allocation reads from one member: its header. */
export type VolumeSource = Pick<Instance, 'dataset' | 'transferSyntaxUid'>;

const isPositiveFiniteNumber = (value: number) =>
  Number.isFinite(value) && value > 0;

// The JPEG 2000 decoders keep a codestream precision above Bits Stored, as
// GDCM does, and some writers declare 8 bits stored over a deeper codestream.
function understatedBits({ dataset, transferSyntaxUid }: VolumeSource) {
  const stored = numberOr(getDatasetTag(dataset, Tags.BitsStored), 0);
  const allocated = numberOr(getDatasetTag(dataset, Tags.BitsAllocated), 0);
  return JPEG_2000_SYNTAXES.has(transferSyntaxUid ?? '') &&
    stored > 0 &&
    stored <= 8 &&
    allocated > 8
    ? { stored, allocated }
    : undefined;
}

const bufferFormats = (source: VolumeSource) => {
  const formats = instancePixelFormats(source.dataset);
  const understated = understatedBits(source);
  return understated === undefined
    ? formats
    : formats.map((format) => ({
        ...format,
        bitsStored: understated.allocated,
      }));
};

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
  const valueOf = (tag: string) => getDatasetTag(dataset, tag);
  const frames = sources.map((source) => frameCount(source.dataset));
  return {
    rows: numberOr(valueOf(Tags.Rows), 0),
    columns: numberOr(valueOf(Tags.Columns), 0),
    samplesPerPixel:
      paletteSampleBits(dataset) !== undefined
        ? 3
        : numberOr(valueOf(Tags.SamplesPerPixel), 1),
    slices: frames.reduce((sum, count) => sum + count, 0),
    /** The first slice each member fills; its frames follow on from there. */
    firstSlices: frames.reduce<number[]>((firsts, _count, member) => {
      firsts.push(member === 0 ? 0 : firsts[member - 1] + frames[member - 1]);
      return firsts;
    }, []),
  };
}

const declaredSpacing = (dataset: DicomDataset, tag: string) => {
  const value = Number(getFrameText(dataset, tag));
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
  reconstruction: Reconstruction
) {
  const { dataset } = sources[0];
  if (
    !unplacedFiles(sources, reconstruction) ||
    declaredSpacing(dataset, Tags.SpacingBetweenSlices) !== undefined
  )
    return [];
  const thickness = declaredSpacing(dataset, Tags.SliceThickness);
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

function allocationSpacing(
  dataset: DicomDataset,
  { reconstruction }: ReturnType<typeof allocationGeometry>
) {
  const sliceSpacing = reconstruction.sliceSpacing ?? 0;
  const z = isPositiveFiniteNumber(sliceSpacing)
    ? sliceSpacing
    : declaredSliceSpacing(dataset);
  return [...readPixelSpacing(dataset), z];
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
    spacing: allocationSpacing(sources[0].dataset, geometry),
    bufferType: getVolumeBufferType(sources.flatMap(bufferFormats)),
  };
}

/** Lays out the planned members of an image collection, with allocation warnings. */
export function planVolumeAllocation(
  sources: readonly VolumeSource[],
  orientation: number[] | undefined,
  reconstruction: Reconstruction
) {
  const layout = volumeLayout(sources, orientation, reconstruction);
  const { spacing, warnings } = applyUltrasoundSpacing(layout.spacing, sources);
  return {
    layout: { ...layout, spacing },
    warnings: [
      ...warnings,
      ...bitDepthWarnings(sources),
      ...nmStackWarnings(sources),
      ...skewWarnings(sources),
      ...assumedSpacingWarnings(sources, reconstruction),
    ],
  };
}
