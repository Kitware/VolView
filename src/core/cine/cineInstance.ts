import {
  EXPLICIT_VR_LITTLE_ENDIAN,
  IMPLICIT_VR_LITTLE_ENDIAN,
} from '@/src/dicom/core/metadata/dicomLayout';
import {
  getDatasetTag,
  getDatasetText,
} from '@/src/dicom/core/metadata/datasetAccess';
import { indexFrames } from '@/src/dicom/core/pixels/frameIndex';
import {
  isUltrasoundMultiframeSopClass,
  Tags,
} from '@/src/dicom/core/metadata/dicomTags';
import { readBytes } from '@/src/dicom/core/source/byteSource';
import { splitEncapsulatedFrames } from '@/src/dicom/core/pixels/encapsulatedFrames';
import { numberOr, trimDicomPadding } from '@/src/dicom/core/utils';
import { ultrasoundRegionsOf } from '@/src/dicom/core/metadata/ultrasoundRegion';
import type { DicomDataset } from '@/src/dicom/core/metadata/dicomDataset';
import type { Instance } from '@/src/dicom/core/instance/readInstance';

const JPEG_BASELINE = '1.2.840.10008.1.2.4.50';

const NATIVE_TRANSFER_SYNTAXES = new Set([
  IMPLICIT_VR_LITTLE_ENDIAN,
  EXPLICIT_VR_LITTLE_ENDIAN,
]);

const SUPPORTED_TRANSFER_SYNTAXES = new Set([
  ...NATIVE_TRANSFER_SYNTAXES,
  JPEG_BASELINE,
]);

export const isNativeTransferSyntax = (uid: string) =>
  NATIVE_TRANSFER_SYNTAXES.has(uid);

export type CineHeader = {
  transferSyntaxUID: string;
  rows: number;
  cols: number;
  numberOfFrames: number;
  samplesPerPixel: number;
  planarConfiguration: number;
  photometricInterpretation: string;
  pixelSpacing?: [number, number];
  frameTimeMs?: number;
  regions: ReturnType<typeof ultrasoundRegionsOf>;
};

const finiteOrUndefined = (dataset: DicomDataset, tag: string) => {
  const value = numberOr(getDatasetTag(dataset, tag), NaN);
  return Number.isFinite(value) ? value : undefined;
};

// Absent or zero counts read as their defaults.
const countOr = (dataset: DicomDataset, tag: string, fallback: number) =>
  numberOr(getDatasetTag(dataset, tag), NaN) || fallback;

function positivePair(dataset: DicomDataset, tag: string) {
  const values = (getDatasetTag(dataset, tag) ?? '')
    .split('\\')
    .map((value) => numberOr(value, NaN));
  const [first, second] = values;
  return values.length >= 2 && first > 0 && second > 0
    ? ([first, second] as [number, number])
    : undefined;
}

const transferSyntaxOf = (instance: Instance) =>
  trimDicomPadding(instance.transferSyntaxUid ?? '');

/** What a cine clip shows and plays, from the header alone. */
export function readCineHeader(instance: Instance): CineHeader {
  const { dataset } = instance;
  return {
    transferSyntaxUID: transferSyntaxOf(instance),
    rows: countOr(dataset, Tags.Rows, 0),
    cols: countOr(dataset, Tags.Columns, 0),
    numberOfFrames: countOr(dataset, Tags.NumberOfFrames, 1),
    samplesPerPixel: countOr(dataset, Tags.SamplesPerPixel, 1),
    planarConfiguration: countOr(dataset, Tags.PlanarConfiguration, 0),
    photometricInterpretation: getDatasetText(
      dataset,
      Tags.PhotometricInterpretation
    ),
    pixelSpacing: positivePair(dataset, Tags.PixelSpacing),
    frameTimeMs: finiteOrUndefined(dataset, Tags.FrameTime),
    regions: ultrasoundRegionsOf(dataset),
  };
}

// Native clips play as 8 bit grayscale or RGB only.
function supportedNativePixels(dataset: DicomDataset) {
  if (countOr(dataset, Tags.BitsAllocated, 8) !== 8) return false;
  const photometric = getDatasetText(dataset, Tags.PhotometricInterpretation);
  const samples = countOr(dataset, Tags.SamplesPerPixel, 1);
  if (samples === 1) return photometric === 'MONOCHROME2';
  return samples === 3 && photometric === 'RGB';
}

/**
 * Whether an instance plays as a cine clip: a Part 10 ultrasound multi-frame
 * image of more than one frame, in a syntax and pixel format the player reads.
 */
export function isCineInstance(instance: Instance) {
  const { dataset } = instance;
  const transferSyntax = transferSyntaxOf(instance);
  return (
    instance.layout?.preamble === true &&
    instance.pixelData !== undefined &&
    isUltrasoundMultiframeSopClass(getDatasetText(dataset, Tags.SOPClassUID)) &&
    numberOr(getDatasetTag(dataset, Tags.NumberOfFrames), NaN) > 1 &&
    SUPPORTED_TRANSFER_SYNTAXES.has(transferSyntax) &&
    (!isNativeTransferSyntax(transferSyntax) || supportedNativePixels(dataset))
  );
}

async function readNativeFrames(instance: Instance, signal: AbortSignal) {
  const index = indexFrames(instance);
  if (index.kind !== 'indexed')
    throw new Error(`Cannot locate the cine frames: ${index.detail}`);
  const { frames, frameLength, start } = index;
  const bytes = await readBytes(instance.source, signal, {
    start,
    end: start + frames * frameLength,
  });
  if (bytes.length < frames * frameLength)
    throw new Error('The cine Pixel Data is cut short');
  return Array.from({ length: frames }, (_, frame) =>
    bytes.subarray(frame * frameLength, (frame + 1) * frameLength)
  );
}

/** Each frame's stored bytes: raw samples when native, a codestream when encapsulated. */
export async function readCineFrames(
  instance: Instance,
  header: CineHeader,
  signal: AbortSignal
) {
  if (isNativeTransferSyntax(header.transferSyntaxUID))
    return readNativeFrames(instance, signal);
  if (!instance.pixelData || instance.pixelData.length !== undefined)
    throw new Error('The cine Pixel Data is not encapsulated');
  const value = await readBytes(instance.source, signal, {
    start: instance.pixelData.valueOffset,
  });
  return splitEncapsulatedFrames(value, header.numberOfFrames);
}
