import { fromBlob, fromUrl } from '@/src/dicom/core/source/byteSource';
import {
  getDatasetModality,
  getDatasetTag,
} from '@/src/dicom/core/metadata/datasetAccess';
import {
  unreadElements,
  type DicomDataset,
} from '@/src/dicom/core/metadata/dicomDataset';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import type { DicomRuntime } from '@/src/dicom/core/runtime/createDicomRuntime';
import { isDroppedRadiotherapy } from '@/src/dicom/core/header/readDicomHeader';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import {
  nativeFramesOverrun,
  positiveInteger,
  shapeOf,
} from '@/src/dicom/core/pixels/frameIndex';
import { declinedBits } from '@/src/dicom/core/pixels/nativeFrame';
import { useDicomRuntimeStore } from '@/src/store/dicom-runtime';
import { Skip } from '@/src/utils/evaluateChain';
import {
  ImportHandler,
  asIntermediateResult,
  asOkayResult,
} from '@/src/io/import/common';
import { DataSource, getDataSourceName } from '@/src/io/import/dataSource';
import { FILE_EXT_TO_MIME } from '@/src/io/mimeTypes';
import { getErrorDetail } from '@/src/utils';
import { surfaceWarning, useMessageStore } from '@/src/store/messages';
import { Maybe } from '@/src/types';

// A folder of files that hold an unreadable element, or are skipped, for the
// same reason would raise one notice per file, so each reason is reported once
// per session.
const noticed = new WeakMap<object, Set<string>>();

const noticesOnce =
  (warn: typeof surfaceWarning) =>
  (key: string, title: string, details: string) => {
    const store = useMessageStore();
    const seen = noticed.get(store) ?? new Set<string>();
    noticed.set(store, seen);
    if (seen.has(key)) return;
    seen.add(key);
    warn(title, details);
  };
type Notice = ReturnType<typeof noticesOnce>;

/** Values held by an element that could not be read fall back to defaults. */
const reportUnread = (
  notice: Notice,
  name: Maybe<string>,
  dataset: DicomDataset
) =>
  unreadElements(dataset).forEach(({ tag, reason }) =>
    notice(
      `unread:${tag}`,
      'A DICOM element could not be read',
      `${name ?? 'A file'} has (${tag.slice(0, 4)},${tag.slice(4)}) whose ` +
        `value could not be read (${reason}), so values it holds fall back ` +
        'to their defaults. Other files like it were read the same way ' +
        'without further notice.'
    )
  );

const isDicom = (dataSource: DataSource) =>
  (dataSource.type === 'file' &&
    dataSource.fileType === FILE_EXT_TO_MIME.dcm) ||
  (dataSource.type === 'uri' && dataSource.mime === FILE_EXT_TO_MIME.dcm);

// A remote header is read from the stream already opened to sniff its type;
// pixels are fetched again later, so that stream closes after the header.
async function readHeader(dataSource: DataSource, runtime: DicomRuntime) {
  const never = new AbortController().signal;
  if (dataSource.type === 'file')
    return runtime.readInstance(fromBlob(dataSource.file), never);
  if (dataSource.type !== 'uri') throw new Error('Not a DICOM source');
  const source = fromUrl(dataSource.uri, { fetch: runtime.fetch });
  const { fetcher } = dataSource;
  if (!fetcher) return runtime.readInstance(source, never);
  try {
    const header = await runtime.readInstance(
      { read: () => fetcher.getStream() },
      never
    );
    return Object.freeze({ ...header, source });
  } finally {
    fetcher.close();
  }
}

/** Why a readable DICOM object is not imported, or undefined when it holds an image. */
function whySkipped(dataset: DicomDataset, name: Maybe<string>) {
  const modality = getDatasetModality(dataset);
  if (isDroppedRadiotherapy(modality))
    return {
      key: `unsupported:${modality}`,
      title: `DICOM ${modality} modality is not supported. File ${name} will be skipped.`,
      details: `Other ${modality} files are skipped without further notice.`,
    };
  // Reports, key objects and directories carry no pixel matrix to allocate.
  if (getDatasetTag(dataset, Tags.Rows) === undefined) {
    const which = modality ? ` (modality ${modality})` : '';
    return {
      key: `no-image:${modality ?? ''}`,
      title: `DICOM file ${name} holds no image${which}. It will be skipped.`,
      details: `Other files that hold no image${which} are skipped without further notice.`,
    };
  }
  return undefined;
}

/** Why an image's header shows it cannot load, or undefined when it can. */
function whyRefused(instance: Instance) {
  const { rows, columns, samplesPerPixel, frames } = shapeOf(instance);
  if (![rows, columns, samplesPerPixel].every(positiveInteger))
    return 'its Rows, Columns or Samples per Pixel is not a positive integer';
  // A single frame that runs short still holds its slice's place in a stack.
  const overrun = frames > 1 ? nativeFramesOverrun(instance) : undefined;
  if (overrun !== undefined)
    return `it declares more frames than its Pixel Data holds: ${overrun}`;
  const bits = declinedBits(instance);
  if (bits !== undefined) return `its pixels cannot be decoded (${bits})`;
  return undefined;
}

/**
 * Reads a DICOM source's header and hands it on as an instance to import later,
 * telling the user through `warn` what it could not read or skipped.
 */
export const dicomHandler = (warn = surfaceWarning): ImportHandler => {
  const notice = noticesOnce(warn);
  return async (dataSource) => {
    if (!isDicom(dataSource)) return Skip;

    const name = getDataSourceName(dataSource);
    const { runtime } = useDicomRuntimeStore();

    const instance = await readHeader(dataSource, runtime).catch((error) => {
      const detail = getErrorDetail(
        error,
        'the file could not be parsed as valid DICOM (check browser console for details)'
      );
      throw new Error(`Failed to read DICOM tags from ${name}: ${detail}`, {
        cause: error,
      });
    });

    const skipped = whySkipped(instance.dataset, name);
    if (skipped) {
      notice(skipped.key, skipped.title, skipped.details);
      return asOkayResult(dataSource);
    }
    const refused = whyRefused(instance);
    if (refused !== undefined)
      throw new Error(`Cannot load DICOM file ${name}: ${refused}`);
    reportUnread(notice, name, instance.dataset);

    // Provenance only needs the URI or file; the instance reads its own bytes.
    const parent = { ...dataSource };
    if (parent.type === 'uri') delete parent.fetcher;

    return asIntermediateResult([{ type: 'dicom', instance, parent }]);
  };
};

export default dicomHandler();
