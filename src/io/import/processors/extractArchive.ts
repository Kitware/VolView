import { extractFilesFromZip } from '@/src/io/zip';
import {
  ImportHandler,
  type ArchiveCache,
  type ArchiveContents,
  asIntermediateResult,
  isArchive,
} from '@/src/io/import/common';
import { Skip } from '@/src/utils/evaluateChain';
import { omit } from '@/src/utils';
import { DataSource, findStateFileLeaves } from '@/src/io/import/dataSource';

const withoutLeadingSlashes = (path: string) => path.replace(/^\/+/, '');

const readArchive = (file: File, cache?: ArchiveCache) => {
  const cached = cache?.get(file);
  if (cached) return cached;
  const pending = extractFilesFromZip(file).then((entries) =>
    entries.map((entry) => ({
      path: withoutLeadingSlashes(entry.archivePath),
      file: entry.file,
    }))
  );
  cache?.set(file, pending);
  return pending;
};

const memberIndexes = new WeakMap<ArchiveContents, Map<string, File>>();

// Built once per archive since state files restore members one at a time.
const findMember = (contents: ArchiveContents, path: string) => {
  let index = memberIndexes.get(contents);
  if (!index) {
    // Reversed so the first of duplicate paths wins.
    index = new Map(
      [...contents].reverse().map((entry) => [entry.path, entry.file] as const)
    );
    memberIndexes.set(contents, index);
  }
  return index.get(withoutLeadingSlashes(path));
};

/**
 * Extracts all files from an archive.
 * @param dataSource
 */
const extractArchive: ImportHandler = async (dataSource, context) => {
  if (isArchive(dataSource)) {
    const leaf = findStateFileLeaves(dataSource)[0];
    const [target, ...remaining] = leaf?.archivePaths ?? [];
    const contents = await readArchive(dataSource.file, context?.archiveCache);
    const entries = target
      ? [
          {
            path: target,
            file: findMember(contents, target),
          },
        ]
      : contents;
    const newSources = entries.map(({ path, file }): DataSource => {
      if (!file)
        throw new Error('File ' + path + ' does not exist in the zip file');
      return {
        type: 'file',
        file,
        fileType: '',
        ...(leaf
          ? {
              stateFileLeaf: {
                ...omit(leaf, 'archivePaths'),
                ...(remaining.length > 0 ? { archivePaths: remaining } : {}),
              },
            }
          : {}),
        parent: {
          type: 'archive',
          path,
          parent: dataSource,
        },
      };
    });
    return asIntermediateResult(newSources);
  }
  return Skip;
};

export default extractArchive;
