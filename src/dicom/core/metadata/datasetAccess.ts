import {
  findElement,
  type DicomDataset,
  type DicomElement,
} from './dicomDataset';
import { Tags } from './dicomTags';
import { numberOr } from '../utils';

/** Text and numeric values retain multiplicity; sequences and opaque bytes do not become text. */
function getElementText({ values }: DicomElement) {
  return values.kind === 'text' || values.kind === 'number'
    ? values.values.join('\\')
    : undefined;
}

export function getDatasetTag(dataset: DicomDataset | undefined, tag: string) {
  const element = dataset && findElement(dataset, tag);
  return element ? getElementText(element) : undefined;
}

/** The tag's text, its padding already stripped; empty when absent. */
export const getDatasetText = (
  dataset: DicomDataset | undefined,
  tag: string
) => getDatasetTag(dataset, tag) ?? '';

/** The tag's number, `fallback` when absent or not a finite number. */
export const datasetNumber = (
  dataset: DicomDataset | undefined,
  tag: string,
  fallback = NaN
) => numberOr(getDatasetTag(dataset, tag), fallback);

export const getDatasetModality = (dataset: DicomDataset | undefined) =>
  getDatasetText(dataset, Tags.Modality) || undefined;

/** Low values display bright; decoders keep stored values and displays invert. */
export const isMonochrome1 = (dataset: DicomDataset | undefined) =>
  getDatasetText(dataset, Tags.PhotometricInterpretation) === 'MONOCHROME1';
