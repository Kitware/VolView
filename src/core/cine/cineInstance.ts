import {
  datasetNumber,
  getDatasetTag,
  getDatasetText,
} from '@/src/dicom/core/metadata/datasetAccess';
import { parseDicomNumbers } from '@/src/dicom/core/utils';
import {
  isUltrasoundMultiframeSopClass,
  Tags,
} from '@/src/dicom/core/metadata/dicomTags';
import { frameCount } from '@/src/dicom/core/pixels/pixelDecoder';
import type { DicomDataset } from '@/src/dicom/core/metadata/dicomDataset';
import type { Instance } from '@/src/dicom/core/instance/readInstance';

export type CineHeader = {
  rows: number;
  cols: number;
  numberOfFrames: number;
  frameTimeMs?: number;
};

/** A duration or rate that can time playback: finite and above zero. */
const usable = (value: number | undefined) =>
  value !== undefined && Number.isFinite(value) && value > 0
    ? value
    : undefined;

/** The mean of a Frame Time Vector's increments after the first frame's, which is 0. */
function meanIncrement(dataset: DicomDataset) {
  const increments =
    parseDicomNumbers(getDatasetTag(dataset, Tags.FrameTimeVector))?.slice(1) ??
    [];
  if (increments.length === 0) return undefined;
  return usable(
    increments.reduce((sum, increment) => sum + increment, 0) /
      increments.length
  );
}

/**
 * How long each frame shows, in milliseconds: Frame Time, else the mean
 * increment of Frame Time Vector, else one over Recommended Display Frame
 * Rate, else one over Cine Rate. Undefined when none can time playback.
 */
function readFrameTime(dataset: DicomDataset) {
  const perFrame =
    usable(datasetNumber(dataset, Tags.FrameTime)) ?? meanIncrement(dataset);
  if (perFrame !== undefined) return perFrame;
  const perSecond =
    usable(datasetNumber(dataset, Tags.RecommendedDisplayFrameRate)) ??
    usable(datasetNumber(dataset, Tags.CineRate));
  return perSecond === undefined ? undefined : 1000 / perSecond;
}

/** What a cine clip shows and plays, from the header alone. */
export function readCineHeader({ dataset }: Instance): CineHeader {
  return {
    rows: datasetNumber(dataset, Tags.Rows, 0),
    cols: datasetNumber(dataset, Tags.Columns, 0),
    numberOfFrames: frameCount(dataset),
    frameTimeMs: readFrameTime(dataset),
  };
}

/**
 * Whether an instance plays as a cine clip: an ultrasound multi-frame image
 * of more than one frame, however it stores its frames. A clip its decoders
 * cannot read fails as a clip, as it would fail as a volume.
 */
export function isCineInstance({ dataset }: Instance) {
  return (
    isUltrasoundMultiframeSopClass(getDatasetText(dataset, Tags.SOPClassUID)) &&
    frameCount(dataset) > 1
  );
}
