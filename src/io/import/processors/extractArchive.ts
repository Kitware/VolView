import { cachedBy } from '@/src/dicom/core/utils';
import { archivePathKey, extractFilesFromZip } from '@/src/io/zip';
import {
  ImportHandler,
  type ArchiveCache,
  type ArchiveContents,
  type ImportContext,
  asIntermediateResult,
  isArchive,
} from '@/src/io/import/common';
import { Skip } from '@/src/utils/evaluateChain';
import { fetchFile } from '@/src/utils/fetch';
import type { ArchiveSource, DataSource } from '@/src/io/import/dataSource';

const readArchive = (file: File, cache?: ArchiveCache) => {
  const cached = cache?.get(file);
  if (cached) return cached;
  const pending = extractFilesFromZip(file).then((entries) =>
    entries.map((entry) => ({
      path: archivePathKey(entry.archivePath),
      file: entry.file,
    }))
  );
  cache?.set(file, pending);
  return pending;
};

// Built once per archive since state files restore members one at a time.
const memberIndex = cachedBy(
  (contents: ArchiveContents) =>
    // Reversed so the first of duplicate paths wins.
    new Map(
      [...contents].reverse().map((entry) => [entry.path, entry.file] as const)
    )
);

const findMember = (contents: ArchiveContents, path: string) =>
  memberIndex(contents).get(archivePathKey(path));

/**
 * Extracts all files from an archive.
 * @param dataSource
 */
const extractArchive: ImportHandler = async (dataSource, context) => {
  if (!isArchive(dataSource)) return Skip;
  const contents = await readArchive(dataSource.file, context?.archiveCache);
  return asIntermediateResult(
    contents.map(
      ({ path, file }): DataSource => ({
        type: 'file',
        file,
        fileType: '',
        parent: { type: 'archive', path, parent: dataSource },
      })
    )
  );
};

async function archiveFileOf(
  source: DataSource,
  context?: ImportContext
): Promise<File> {
  if (source.type === 'file') return source.file;
  if (source.type === 'uri')
    return fetchFile(source.uri, source.name, {
      cache: context?.fetchFileCache,
    });
  if (source.type === 'archive') return memberFileOf(source, context);
  throw new Error(`A ${source.type} source is not an archive`);
}

async function memberFileOf(source: ArchiveSource, context?: ImportContext) {
  const contents = await readArchive(
    await archiveFileOf(source.parent, context),
    context?.archiveCache
  );
  const file = findMember(contents, source.path);
  if (!file)
    throw new Error('File ' + source.path + ' does not exist in the zip file');
  return file;
}

/**
 * Extracts the one member a saved session names, reading each enclosing
 * archive once per import through the caches.
 */
export const extractArchiveMember: ImportHandler = async (
  dataSource,
  context
) => {
  if (dataSource.type !== 'archive') return Skip;
  const file = await memberFileOf(dataSource, context);
  return asIntermediateResult([
    { type: 'file', file, fileType: '', parent: dataSource },
  ]);
};

export default extractArchive;
