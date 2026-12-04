import { getFrameTag } from '@/src/dicom/core/metadata/functionalGroups';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { trimDicomPadding } from '@/src/dicom/core/utils';
import type { DicomDataset } from '@/src/dicom/core/metadata/dicomDataset';

const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

const parseValues = (value?: string) =>
  value
    ?.split('\\')
    .map(trimDicomPadding)
    .map((token) => (decimal.test(token) ? Number(token) : NaN)) ?? [];

function readWindow(dataset: DicomDataset) {
  const centers = parseValues(getFrameTag(dataset, Tags.WindowLevel));
  const widths = parseValues(getFrameTag(dataset, Tags.WindowWidth));
  const voiFunction =
    getFrameTag(dataset, Tags.VOILUTFunction)?.trim().toUpperCase() || 'LINEAR';
  if (
    !centers.length ||
    centers.length !== widths.length ||
    !centers.every(Number.isFinite) ||
    !widths.every((width) => Number.isFinite(width) && width > 0) ||
    !['LINEAR', 'LINEAR_EXACT'].includes(voiFunction)
  )
    return undefined;
  return { center: centers[0], width: widths[0], voiFunction };
}

export function getConsistentDicomWindowRange(
  datasets: readonly DicomDataset[]
): [number, number] | undefined {
  const windows = datasets.map(readWindow);
  const first = windows[0];
  if (
    !first ||
    !windows.every(
      (window) =>
        window?.center === first.center &&
        window.width === first.width &&
        window.voiFunction === first.voiFunction
    )
  )
    return undefined;
  // DICOM LINEAR has half-value offsets; LINEAR_EXACT uses the full width.
  const offset = first.voiFunction === 'LINEAR' ? 1 : 0;
  const center = first.center - offset / 2;
  const halfWidth = (first.width - offset) / 2;
  const min = center - halfWidth;
  const max = center + halfWidth;
  return Number.isFinite(min) &&
    Number.isFinite(max) &&
    min < max &&
    Number.isFinite(max - min)
    ? [min, max]
    : undefined;
}
