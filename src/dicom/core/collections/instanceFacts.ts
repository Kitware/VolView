import { cross, dot, magnitude, orientationsAgree } from './orientation';
import { multiframeGeometry } from './multiframeGeometry';
import type { InstanceFacts } from './planDicomCollections';
import { SOP_CLASS_RT_DOSE, Tags } from '../metadata/dicomTags';
import { findElement, type DicomDataset } from '../metadata/dicomDataset';
import {
  getDatasetModality,
  getDatasetTag,
  getDatasetText,
  isMonochrome1,
} from '../metadata/datasetAccess';
import {
  frameNumber,
  getFrameTag,
  getFrameText,
} from '../metadata/functionalGroups';
import { frameCount } from '../pixels/pixelDecoder';
import { decodedSamplesPerPixel } from '../volume/pixelFormat';
import { cachedBy, parseDicomNumbers } from '../utils';

// The parser strips DICOM padding, so a value that was only padding is empty,
// and an empty value is absent.
const textOf = (metadata: DicomDataset, tag: string) =>
  getFrameText(metadata, tag) || undefined;

// Hard facts are compared for equality, so '04', '4' and '4.0' must be one
// value. A value that is not a number keeps its own spelling.
const numericTextOf = (metadata: DicomDataset, tag: string) => {
  const text = textOf(metadata, tag);
  if (text === undefined) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? String(value) : text;
};

const numberOf = (metadata: DicomDataset, tag: string) => {
  const value = frameNumber(metadata, tag);
  return Number.isFinite(value) ? value : undefined;
};

const vectorOf = (
  metadata: DicomDataset,
  tag: string,
  length: number,
  frameIndex: number
) => {
  const values = parseDicomNumbers(getFrameTag(metadata, tag, frameIndex));
  return values?.length === length ? values : undefined;
};

/**
 * How far the unit row and column cosines may be from square before the skew
 * is reported, and how near parallel before they span no plane. GDCM's own
 * validity check allows a thousandth.
 */
const ORTHOGONALITY_TOLERANCE = 1e-3;

/**
 * The axis scaled to unit length, or undefined when it has no length to scale. A
 * printed cosine is never exactly unit, so the length it was written with is
 * corrected rather than judged.
 */
const unitize = (axis: number[]) => {
  const size = magnitude(axis);
  return size > 0 ? axis.map((component) => component / size) : undefined;
};

/**
 * Unit row and column cosines, with the cosine of the angle they made, or
 * undefined when they span no plane. A column skewed past the tolerance is
 * squared to the row, which keeps the slice normal the declared axes give, so
 * slices still order by position along it.
 */
const squaredAxesOf = (metadata: DicomDataset, frameIndex: number) => {
  const cosines = vectorOf(
    metadata,
    Tags.ImageOrientationPatient,
    6,
    frameIndex
  );
  if (cosines === undefined) return undefined;

  const row = unitize(cosines.slice(0, 3));
  const column = unitize(cosines.slice(3, 6));
  if (row === undefined || column === undefined) return undefined;
  const skew = dot(row, column);
  if (Math.abs(skew) <= ORTHOGONALITY_TOLERANCE)
    return { orientation: [...row, ...column], skew: Math.abs(skew) };
  const square = column.map((value, index) => value - skew * row[index]);
  const size = magnitude(square);
  if (size < ORTHOGONALITY_TOLERANCE) return undefined;

  return {
    orientation: [...row, ...square.map((value) => value / size)],
    skew: Math.abs(skew),
  };
};

/** Degrees the declared row and column are off square, when past the tolerance. */
export const orientationSkew = (metadata: DicomDataset, frameIndex = 0) => {
  const skew = squaredAxesOf(metadata, frameIndex)?.skew ?? 0;
  return skew > ORTHOGONALITY_TOLERANCE
    ? (Math.asin(skew) * 180) / Math.PI
    : undefined;
};

/**
 * The slice normal of a validated orientation: the row cosines crossed with
 * the column cosines, which is only the z axis for an axial acquisition.
 * Unit length to within the orthogonality tolerance, since the two axes are
 * unit and square to it.
 */
export const sliceNormalOf = (orientation: number[] | undefined) =>
  orientation === undefined
    ? undefined
    : cross(orientation.slice(0, 3), orientation.slice(3, 6));

/** Where a position sits along a slice normal, in mm. */
export const projectOnNormal = (
  normal: number[] | undefined,
  position: number[] | undefined
) =>
  normal === undefined || position === undefined
    ? undefined
    : dot(normal, position);

// A pixel spacing of zero or less places no sample anywhere.
const pixelSpacingOf = (metadata: DicomDataset, frameIndex: number) => {
  const spacing = parseDicomNumbers(
    getFrameTag(metadata, Tags.PixelSpacing, frameIndex),
    2
  );
  return spacing?.length === 2 && spacing.every((value) => value > 0)
    ? spacing
    : undefined;
};

/**
 * How far the first Grid Frame Offset Vector value may sit from zero, or from
 * the patient z it repeats, in mm: a micrometer, as one plane printed two
 * ways may differ by.
 */
const GRID_ORIGIN_TOLERANCE_MM = 1e-3;
const IDENTITY_ORIENTATION = [1, 0, 0, 0, 1, 0];

/**
 * Whether Grid Frame Offset Vector steps the frames: where Frame Increment
 * Pointer names it, or in any RT Dose that has one, since RT Dose files that
 * omit or misstate the pointer still step their planes by it, as GDCM reads
 * them.
 */
const steppedByGridOffsets = (metadata: DicomDataset) => {
  const pointer = findElement(metadata, Tags.FrameIncrementPointer);
  return (
    (pointer?.values.kind === 'attributeTag' &&
      pointer.values.values.some(
        ({ group, element }) => group === 0x3004 && element === 0x000c
      )) ||
    (getDatasetText(metadata, Tags.SOPClassUID) === SOP_CLASS_RT_DOSE &&
      getDatasetText(metadata, Tags.GridFrameOffsetVector) !== '')
  );
};

/**
 * Each frame's position from Grid Frame Offset Vector (PS3.3 C.8.8.3.2), or
 * undefined when the vector cannot place every frame. The offsets run from
 * Image Position (Patient) along the row and column cross product: relative
 * when the first is zero, or patient z when the first is that position's z,
 * which only the identity orientation allows.
 */
function gridFramePositions(metadata: DicomDataset) {
  const offsets = parseDicomNumbers(
    getDatasetTag(metadata, Tags.GridFrameOffsetVector)
  );
  const orientation = squaredAxesOf(metadata, 0)?.orientation;
  const normal = sliceNormalOf(orientation);
  const origin = vectorOf(metadata, Tags.ImagePositionPatient, 3, 0);
  if (
    offsets === undefined ||
    offsets.length !== frameCount(metadata) ||
    normal === undefined ||
    origin === undefined
  )
    return undefined;
  const [first] = offsets;
  const relative = Math.abs(first) <= GRID_ORIGIN_TOLERANCE_MM;
  const absolute =
    Math.abs(first - origin[2]) <= GRID_ORIGIN_TOLERANCE_MM &&
    orientationsAgree(IDENTITY_ORIENTATION, orientation as number[]);
  if (!relative && !absolute) return undefined;
  // The first frame sits at Image Position (Patient) either way.
  return offsets.map((offset) =>
    origin.map((value, axis) => value + (offset - first) * normal[axis])
  );
}

/**
 * The frames of an instance whose Frame Increment Pointer names Grid Frame
 * Offset Vector, or of an RT Dose that has that vector whatever its pointer
 * says; undefined for any other instance. `positions` is undefined when the
 * vector cannot place them.
 */
export const gridFrames = cachedBy((metadata: DicomDataset) =>
  steppedByGridOffsets(metadata)
    ? { positions: gridFramePositions(metadata) }
    : undefined
);

/**
 * Where an instance places its samples, for callers that need nothing else.
 * Reading it costs three tag lookups rather than the twenty a full fact read
 * takes, which a volume of two thousand slices notices.
 */
export function readGeometryFacts(metadata: DicomDataset, frameIndex = 0) {
  return {
    orientation: squaredAxesOf(metadata, frameIndex)?.orientation,
    position:
      gridFrames(metadata)?.positions?.[frameIndex] ??
      vectorOf(metadata, Tags.ImagePositionPatient, 3, frameIndex),
    pixelSpacing: pixelSpacingOf(metadata, frameIndex),
  };
}

function readFacts(metadata: DicomDataset): InstanceFacts {
  const segmentation = getDatasetModality(metadata) === 'SEG';
  const frames = segmentation
    ? undefined
    : multiframeGeometry(metadata, frameCount(metadata));
  const { orientation, position, pixelSpacing } =
    frames ?? readGeometryFacts(metadata);

  return {
    ...(frames
      ? {
          frameReconstruction: frames.reconstruction,
          frameOrientations: frames.frameOrientations,
          framePositions: frames.framePositions,
        }
      : {}),
    sopInstanceUid: textOf(metadata, Tags.SOPInstanceUID),
    sopClassUid: textOf(metadata, Tags.SOPClassUID),
    seriesNumber: numericTextOf(metadata, Tags.SeriesNumber),
    sequenceName: textOf(metadata, Tags.SequenceName),
    sliceThickness: numericTextOf(metadata, Tags.SliceThickness),
    seriesDate: textOf(metadata, Tags.SeriesDate),
    rows: numericTextOf(metadata, Tags.Rows),
    columns: numericTextOf(metadata, Tags.Columns),
    // Members of one volume must decode to the same components.
    samplesPerPixel: String(decodedSamplesPerPixel(metadata)),
    numberOfFrames: String(frameCount(metadata)),
    // A volume displays every slice with one polarity, and the display
    // inverts MONOCHROME1.
    photometricInterpretation: isMonochrome1(metadata)
      ? 'MONOCHROME1'
      : undefined,
    orientation,
    position,
    projectedPosition: projectOnNormal(sliceNormalOf(orientation), position),
    pixelSpacing,
    instanceNumber: numberOf(metadata, Tags.InstanceNumber),
    acquisitionNumber: numericTextOf(metadata, Tags.AcquisitionNumber),
    temporalPositionIdentifier: numericTextOf(
      metadata,
      Tags.TemporalPositionIdentifier
    ),
    echoNumbers: numericTextOf(metadata, Tags.EchoNumbers),
    diffusionBValue: numericTextOf(metadata, Tags.DiffusionBValue),
    // A SEG object is read from one file, so its parts are never joined.
    concatenationUid: segmentation
      ? undefined
      : textOf(metadata, Tags.ConcatenationUID),
    concatenationFrameOffset: numberOf(
      metadata,
      Tags.ConcatenationFrameOffsetNumber
    ),
    ...(segmentation ? { segmentation: true as const } : {}),
  };
}

/** The planning facts of one header. Parsed datasets are immutable, so they are read once. */
export const readInstanceFacts = cachedBy(readFacts);

// Carries a separator no UID can hold, so a fallback key never equals a real
// series key.
const NO_SERIES_UID = 'no-series';

/**
 * The grouping key for one instance's series, led by its Series Instance UID.
 * Instances of different series are planned independently.
 */
export function seriesKeyOf(metadata: DicomDataset) {
  const seriesUid = textOf(metadata, Tags.SeriesInstanceUID);
  const studyUid = encodeURIComponent(
    textOf(metadata, Tags.StudyInstanceUID) ?? ''
  );
  // A series is identified within its study, as DICOMweb addresses it.
  if (seriesUid !== undefined)
    return `${encodeURIComponent(seriesUid)}|${studyUid}`;

  // Escaped, so moving a separator from one part to the other changes the key.
  return [
    NO_SERIES_UID,
    studyUid,
    encodeURIComponent(textOf(metadata, Tags.PatientID) ?? ''),
  ].join('|');
}
