import { fromBlob, fromUrl } from '@/src/dicom/core/source/byteSource';
import {
  unreadElements,
  type DicomDataset,
} from '@/src/dicom/core/metadata/dicomDataset';
import type { DicomRuntime } from '@/src/dicom/core/runtime/createDicomRuntime';
import {
  instanceAdmission,
  type InstanceAdmission,
} from '@/src/dicom/core/instance/instanceAdmission';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import { instanceIdentity } from '@/src/dicom/core/collections/instanceRegistry';
import { useDicomRuntimeStore } from '@/src/store/dicom-runtime';
import { Skip } from '@/src/utils/evaluateChain';
import {
  ImportContext,
  ImportHandler,
  asIntermediateResult,
  asOkayResult,
} from '@/src/io/import/common';
import {
  DataSource,
  getDataSourceName,
  sourceIdentity,
} from '@/src/io/import/dataSource';
import { FILE_EXT_TO_MIME } from '@/src/io/mimeTypes';
import { getErrorDetail } from '@/src/utils';
import { surfaceWarning } from '@/src/store/messages';
import { Maybe } from '@/src/types';

/**
 * A folder of files that hold an unreadable element, or are skipped, for the
 * same reason would raise one notice per file, so each reason is reported once
 * per import: one drop, file dialog, URL list or DICOMweb series. The import's
 * context marks it.
 */
const noticesOncePerImport = (warn: typeof surfaceWarning) => {
  const byImport = new WeakMap<ImportContext, Set<string>>();
  return (context: ImportContext) => {
    const seen = byImport.get(context) ?? new Set<string>();
    byImport.set(context, seen);
    return (key: string, title: string, details: string) => {
      if (seen.has(key)) return;
      seen.add(key);
      warn(title, details);
    };
  };
};
type Notice = ReturnType<ReturnType<typeof noticesOncePerImport>>;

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
async function readHeader(
  dataSource: DataSource,
  runtime: DicomRuntime,
  name: string | undefined
) {
  const never = new AbortController().signal;
  if (dataSource.type === 'file')
    return runtime.readInstance(fromBlob(dataSource.file, { name }), never);
  if (dataSource.type !== 'uri') throw new Error('Not a DICOM source');
  const source = fromUrl(dataSource.uri, { fetch: runtime.fetch, name });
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

/**
 * An instance without a SOP Instance UID is known by the file, URI or archive
 * member it was read from, so reading that source again gives the same
 * instance.
 */
function keyedBySource(instance: Instance, dataSource: DataSource): Instance {
  if (typeof instanceIdentity(instance) === 'string') return instance;
  const key = sourceIdentity(dataSource);
  return key === undefined ? instance : Object.freeze({ ...instance, key });
}

/** The notice for a readable DICOM object that is not imported. */
function skipNotice(
  { reason, modality }: Extract<InstanceAdmission, { kind: 'skipped' }>,
  name: Maybe<string>
) {
  if (reason === 'unsupported-modality')
    return {
      key: `unsupported:${modality}`,
      title: `DICOM ${modality} modality is not supported. ${name ? `File ${name}` : 'A file'} will be skipped.`,
      details: `Other ${modality} files are skipped without further notice.`,
    };
  const which = modality ? ` (modality ${modality})` : '';
  return {
    key: `no-image:${modality ?? ''}`,
    title: `${name ? `DICOM file ${name}` : 'A DICOM file'} holds no image${which}. It will be skipped.`,
    details: `Other files that hold no image${which} are skipped without further notice.`,
  };
}

/**
 * Reads a DICOM source's header and hands it on as an instance to import later,
 * telling the user through `warn` what it could not read or skipped.
 */
export const dicomHandler = (warn = surfaceWarning): ImportHandler => {
  const noticesFor = noticesOncePerImport(warn);
  return async (dataSource, context) => {
    if (!isDicom(dataSource)) return Skip;
    if (!context) throw new Error('DICOM is read only as part of an import');
    const notice = noticesFor(context);

    const name = getDataSourceName(dataSource);
    const { runtime } = useDicomRuntimeStore();

    const header = await readHeader(
      dataSource,
      runtime,
      name ?? undefined
    ).catch((error) => {
      const detail = getErrorDetail(
        error,
        'the file could not be parsed as valid DICOM (check browser console for details)'
      );
      throw new Error(`Failed to read DICOM tags from ${name}: ${detail}`, {
        cause: error,
      });
    });
    const instance = keyedBySource(header, dataSource);

    const admission = instanceAdmission(instance);
    if (admission.kind === 'skipped') {
      const { key, title, details } = skipNotice(admission, name);
      notice(key, title, details);
      return asOkayResult(dataSource);
    }
    if (admission.kind === 'refused')
      throw new Error(`Cannot load DICOM file ${name}: ${admission.reason}`);
    reportUnread(notice, name, instance.dataset);

    // Provenance only needs the URI or file; the instance reads its own bytes.
    const parent = { ...dataSource };
    if (parent.type === 'uri') delete parent.fetcher;

    return asIntermediateResult([{ type: 'dicom', instance, parent }]);
  };
};

export default dicomHandler();
