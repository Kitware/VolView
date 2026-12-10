import type { Instance } from '../instance/readInstance';
import { datasetNumber, getDatasetText } from '../metadata/datasetAccess';
import {
  DEFLATED_EXPLICIT_VR_LITTLE_ENDIAN,
  EXPLICIT_VR_BIG_ENDIAN,
  EXPLICIT_VR_LITTLE_ENDIAN,
  IMPLICIT_VR_LITTLE_ENDIAN,
} from '../metadata/dicomLayout';
import { Tags } from '../metadata/dicomTags';
import { frameCount } from './pixelDecoder';

/** Transfer syntaxes whose Pixel Data is a plain run of fixed-size frames. */
const NATIVE_ENCODINGS: ReadonlySet<string> = new Set([
  IMPLICIT_VR_LITTLE_ENDIAN,
  EXPLICIT_VR_LITTLE_ENDIAN,
  EXPLICIT_VR_BIG_ENDIAN,
]);

/**
 * Where the frames' bytes live, for native encodings: back to back from
 * `start`, within the element, which ends at `end`. An element too short for
 * its frames holds the first of them.
 */
type FrameIndex =
  | Readonly<{
      kind: 'indexed';
      frameLength: number;
      frames: number;
      start: number;
      end: number;
    }>
  | Readonly<{ kind: 'unindexed'; detail: string }>;

const unindexed = (detail: string): FrameIndex => ({
  kind: 'unindexed',
  detail,
});

/** The header's frame shape, NaN where a required value is unreadable. */
export const shapeOf = ({ dataset }: Instance) => ({
  rows: datasetNumber(dataset, Tags.Rows),
  columns: datasetNumber(dataset, Tags.Columns),
  samplesPerPixel: datasetNumber(dataset, Tags.SamplesPerPixel, 1),
  bitsAllocated: datasetNumber(dataset, Tags.BitsAllocated),
  frames: frameCount(dataset),
});

export const positiveInteger = (value: number) =>
  Number.isSafeInteger(value) && value > 0;

/** Bytes one uncompressed frame of this shape takes. */
export const frameByteLength = (shape: {
  rows: number;
  columns: number;
  samplesPerPixel: number;
  bitsAllocated: number;
  photometricInterpretation: string;
}) =>
  // Two pixels share one Cb and one Cr sample: four bytes for six samples.
  shape.photometricInterpretation === 'YBR_FULL_422'
    ? shape.rows * shape.columns * 2
    : shape.rows *
      shape.columns *
      shape.samplesPerPixel *
      (shape.bitsAllocated / 8);

export const ONE_SAMPLE_PHOTOMETRICS = [
  'MONOCHROME1',
  'MONOCHROME2',
  'PALETTE COLOR',
];

/**
 * Uncompressed YBR_FULL_422 Pixel Data of `length` bytes that holds three
 * bytes a pixel kept the label of the JPEG it was decompressed from.
 */
export const sampledPhotometric = (
  declared: string,
  { rows, columns }: Readonly<{ rows: number; columns: number }>,
  frames: number,
  length: number
) =>
  declared === 'YBR_FULL_422' && length >= rows * columns * 3 * frames
    ? 'YBR_FULL'
    : declared;

/**
 * The photometric interpretation the stored samples follow. One sample per
 * pixel with no palette can only be shades of gray, which is what ACR-NEMA
 * files and misspelled values mean.
 */
export function storedPhotometric(instance: Instance) {
  const { dataset, pixelData, transferSyntaxUid } = instance;
  const declared = getDatasetText(dataset, Tags.PhotometricInterpretation);
  const { rows, columns, samplesPerPixel, frames } = shapeOf(instance);
  if (samplesPerPixel === 1)
    return ONE_SAMPLE_PHOTOMETRICS.includes(declared)
      ? declared
      : 'MONOCHROME2';
  return NATIVE_ENCODINGS.has(transferSyntaxUid ?? '')
    ? sampledPhotometric(
        declared,
        { rows, columns },
        frames,
        pixelData?.length ?? 0
      )
    : declared;
}

type NativeLayout = Readonly<{
  kind: 'native';
  frameLength: number;
  frames: number;
  valueOffset: number;
  length: number;
}>;

function nativeLayout(instance: Instance): NativeLayout | FrameIndex {
  const { pixelData, transferSyntaxUid } = instance;
  if (!pixelData || !transferSyntaxUid)
    return unindexed('The header locates no Pixel Data');
  if (transferSyntaxUid === DEFLATED_EXPLICIT_VR_LITTLE_ENDIAN)
    return unindexed('The whole data set is deflated');
  if (!NATIVE_ENCODINGS.has(transferSyntaxUid))
    return unindexed(
      `Transfer syntax ${transferSyntaxUid} is not indexable without a codec`
    );
  if (pixelData.length === undefined)
    return unindexed('Pixel Data has undefined length');
  const photometricInterpretation = storedPhotometric(instance);
  if (/^YBR_(FULL_420|PARTIAL_42[02])$/.test(photometricInterpretation))
    return unindexed(
      `${photometricInterpretation} frames have no supported sample layout`
    );
  const { rows, columns, samplesPerPixel, bitsAllocated, frames } =
    shapeOf(instance);
  if (![rows, columns, samplesPerPixel].every(positiveInteger))
    return unindexed('Rows, Columns or Samples per Pixel is unusable');
  if (!positiveInteger(bitsAllocated) || bitsAllocated % 8 !== 0)
    return unindexed(
      `Bits Allocated ${bitsAllocated} packs samples across bytes`
    );
  return {
    kind: 'native',
    frameLength: frameByteLength({
      rows,
      columns,
      samplesPerPixel,
      bitsAllocated,
      photometricInterpretation,
    }),
    frames,
    valueOffset: pixelData.valueOffset,
    length: pixelData.length,
  };
}

/** Where every frame's bytes are, from the header alone. */
export function indexFrames(instance: Instance): FrameIndex {
  const layout = nativeLayout(instance);
  if (layout.kind !== 'native') return layout;
  const { frameLength, frames, valueOffset, length } = layout;
  if (length === 0) return unindexed('Pixel Data is empty');
  return {
    kind: 'indexed',
    frameLength,
    frames,
    start: valueOffset,
    end: valueOffset + length,
  };
}
