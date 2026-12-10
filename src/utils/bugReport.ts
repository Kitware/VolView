/* global __VERSIONS__, __GIT_SHORT_SHA__ */

import { useDatasetStore } from '@/src/store/datasets';
import { useDICOMStore } from '@/src/store/datasets-dicom';
import { useImageCacheStore } from '@/src/store/image-cache';
import { useSegmentationStore } from '@/src/segmentation/store';
import { COMPOUND_EXTENSIONS } from '@/src/utils/path';

const MAX_ERROR_LENGTH = 4000;

/**
 * An error's message and stack. Chromium's `stack` begins with the message;
 * Firefox's and WebKit's hold only the frames, so the message is added.
 */
export const errorText = (error: Error) => {
  const head = String(error);
  const { stack } = error;
  if (!stack) return head;
  return stack.startsWith(head) ? stack : `${head}\n${stack}`;
};

const getBrowserInfo = (): string =>
  typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown';

const getSourceFormat = (name: string, isDicom: boolean): string => {
  if (isDicom) return 'DICOM';
  const lower = name.toLowerCase();
  const compound = COMPOUND_EXTENSIONS.find((ext) => lower.endsWith(`.${ext}`));
  if (compound) return compound;
  const lastDot = name.lastIndexOf('.');
  return lastDot >= 0 ? name.slice(lastDot + 1).toLowerCase() : 'unknown';
};

const formatScalarType = (constructorName: string): string =>
  constructorName.replace('Array', '');

const formatError = (error?: Error): string => {
  if (!error) return 'No error details available';
  const text = errorText(error);
  return text.length > MAX_ERROR_LENGTH
    ? `${text.slice(0, MAX_ERROR_LENGTH)}\n... (truncated)`
    : text;
};

const collectDatasetInfo = (): string[] => {
  const datasetStore = useDatasetStore();
  const imageCacheStore = useImageCacheStore();
  const dicomStore = useDICOMStore();
  const segmentationStore = useSegmentationStore();

  return datasetStore.idsAsSelections.map((id, i) => {
    const metadata = imageCacheStore.getImageMetadata(id);
    const imageData = imageCacheStore.getVtkImageData(id);

    const dims = metadata
      ? Array.from(metadata.dimensions).join('\u00d7')
      : 'unknown';

    const scalars = imageData?.getPointData().getScalars()?.getData();
    const dataType = scalars
      ? formatScalarType(scalars.constructor.name)
      : 'unknown';

    const isDicom = id in dicomStore.volumeInfo;
    const sourceFormat = metadata
      ? getSourceFormat(metadata.name, isDicom)
      : isDicom
        ? 'DICOM'
        : 'unknown';

    const segCount = segmentationStore.imageMasks(id).length;
    const segPart =
      segCount > 0
        ? ` (segments: ${segCount} as ${segmentationStore.saveFormat})`
        : '';

    return `  [${i}] ${dims} ${dataType} from ${sourceFormat}${segPart}`;
  });
};

export const generateBugReport = (error?: Error): string => {
  const versions = __VERSIONS__;
  const sha = __GIT_SHORT_SHA__;

  const lines = [
    '--- VolView Bug Report ---',
    `Build: volview ${versions.volview} (${sha}) | vtk.js: ${versions['vtk.js']}, itk-wasm: ${versions['itk-wasm']}`,
    `Browser: ${getBrowserInfo()}`,
    '',
    'Error:',
    formatError(error),
  ];

  const datasets = collectDatasetInfo();
  const segmentationStore = useSegmentationStore();

  lines.push('', `Datasets: ${datasets.length}`);
  lines.push(...datasets);
  lines.push(`Save format: ${segmentationStore.saveFormat}`);

  lines.push('--- End Report ---');

  return lines.join('\n');
};
