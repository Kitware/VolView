import type { DicomDataset, DicomElement } from './dicomDataset';
import { trimDicomPadding } from '../utils';

/** Text and numeric values retain multiplicity; sequences and opaque bytes do not become text. */
function getElementText({ values }: DicomElement) {
  switch (values.kind) {
    case 'text':
    case 'number':
      return values.values.join('\\');
    case 'decimal':
      return values.text.join('\\');
    default:
      return undefined;
  }
}

export function getDatasetTag(dataset: DicomDataset | undefined, tag: string) {
  const element = dataset?.elements.find((entry) => entry.tag === tag);
  return element ? getElementText(element) : undefined;
}

/** The tag's text without DICOM padding; empty when absent. */
export const getDatasetText = (
  dataset: DicomDataset | undefined,
  tag: string
) => trimDicomPadding(getDatasetTag(dataset, tag) ?? '');

export const getDatasetModality = (dataset: DicomDataset | undefined) =>
  getDatasetText(dataset, '00080060') || undefined;

const getDatasetPhotometric = (dataset: DicomDataset | undefined) =>
  getDatasetText(dataset, '00280004') || undefined;

/** Low values display bright; decoders keep stored values and displays invert. */
export const isMonochrome1 = (dataset: DicomDataset | undefined) =>
  getDatasetPhotometric(dataset) === 'MONOCHROME1';
