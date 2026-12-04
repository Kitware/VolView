import { dot } from './orientation';
import { multiframeGeometry } from './multiframeGeometry';
import type { InstanceFacts } from './planDicomCollections';
import { Tags } from '../metadata/dicomTags';
import type { DicomDataset } from '../metadata/dicomDataset';
import { getFrameTag } from '../metadata/functionalGroups';
import { frameCount } from '../pixels/pixelDecoder';
import { trimDicomPadding } from '../utils';

// Dataset text keeps DICOM's own byte padding, so a value that is only
// padding is absent rather than an empty string.
const textOf = (metadata: DicomDataset, tag: string) => {
  const value = trimDicomPadding(getFrameTag(metadata, tag) ?? '');
  return value.length > 0 ? value : undefined;
};

// Hard facts are compared for equality, so '04', '4' and '4.0' must be one
// value. A value that is not a number keeps its own spelling.
const numericTextOf = (metadata: DicomDataset, tag: string) => {
  const text = textOf(metadata, tag);
  if (text === undefined) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? String(value) : text;
};

const numberOf = (metadata: DicomDataset, tag: string) => {
  const text = textOf(metadata, tag);
  if (text === undefined) return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
};

// A blank component is absent, not zero: Number('') is 0, which would turn
// '1\\3' into the readable position [1, 0, 3].
const vectorOf = (
  metadata: DicomDataset,
  tag: string,
  length: number,
  frameIndex: number
) => {
  const parts = getFrameTag(metadata, tag, frameIndex)
    ?.split('\\')
    .map(trimDicomPadding);
  if (parts?.length !== length || !parts.every(Boolean)) return undefined;
  const values = parts.map(Number);
  return values.every((value) => Number.isFinite(value)) ? values : undefined;
};

const cross = (left: number[], right: number[]) => [
  left[1] * right[2] - left[2] * right[1],
  left[2] * right[0] - left[0] * right[2],
  left[0] * right[1] - left[1] * right[0],
];

/**
 * How far the unit row and column cosines may be from square before the skew
 * is reported, and how near parallel before they span no plane. GDCM's own
 * validity check allows a thousandth.
 */
const ORTHOGONALITY_TOLERANCE = 1e-3;

const magnitude = (axis: number[]) => Math.sqrt(dot(axis, axis));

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
  const raw = getFrameTag(metadata, Tags.PixelSpacing, frameIndex);
  const parts = raw?.split('\\').slice(0, 2).map(trimDicomPadding);
  const spacing =
    parts?.length === 2 && parts.every(Boolean) ? parts.map(Number) : undefined;
  return spacing !== undefined &&
    spacing.every((value) => Number.isFinite(value) && value > 0)
    ? spacing
    : undefined;
};

/**
 * Where an instance places its samples, for callers that need nothing else.
 * Reading it costs three tag lookups rather than the twenty a full fact read
 * takes, which a volume of two thousand slices notices.
 */
export function readGeometryFacts(metadata: DicomDataset, frameIndex = 0) {
  return {
    orientation: squaredAxesOf(metadata, frameIndex)?.orientation,
    position: vectorOf(metadata, Tags.ImagePositionPatient, 3, frameIndex),
    pixelSpacing: pixelSpacingOf(metadata, frameIndex),
  };
}

/** Reads planning facts and the full frame geometry from the same header. */
export function readInstanceDetails(metadata: DicomDataset) {
  const segmentation = textOf(metadata, Tags.Modality) === 'SEG';
  const frames = segmentation
    ? undefined
    : multiframeGeometry(metadata, frameCount(metadata));
  const { orientation, position, pixelSpacing } =
    frames ?? readGeometryFacts(metadata);

  const facts: InstanceFacts = {
    ...(frames
      ? {
          frameReconstruction: frames.reconstruction,
          frameOrientations: frames.frameOrientations,
          framePositions: frames.framePositions,
        }
      : {}),
    sopInstanceUid: textOf(metadata, Tags.SOPInstanceUID),
    seriesInstanceUid: textOf(metadata, Tags.SeriesInstanceUID),
    seriesNumber: numericTextOf(metadata, Tags.SeriesNumber),
    sequenceName: textOf(metadata, Tags.SequenceName),
    sliceThickness: numericTextOf(metadata, Tags.SliceThickness),
    seriesDate: textOf(metadata, Tags.SeriesDate),
    rows: numericTextOf(metadata, Tags.Rows),
    columns: numericTextOf(metadata, Tags.Columns),
    samplesPerPixel: numericTextOf(metadata, Tags.SamplesPerPixel),
    numberOfFrames: String(frameCount(metadata)),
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
  return { facts, frameGeometry: frames };
}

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
