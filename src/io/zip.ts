import JSZip from 'jszip';
import { basename, dirname, normalize } from '@/src/utils/path';
import { isIgnoredFileName } from '@/src/io/import/shouldSkipImportSource';
import { FileEntry } from './types';

/**
 * The key an archive member is looked up by. ZIP entry names are relative,
 * but extraction prefixes a root member with a slash and a saved path may
 * double one, so `/a.dcm` and `a.dcm`, or `d//a.dcm` and `d/a.dcm`, are one
 * member.
 */
export const archivePathKey = (path: string) =>
  normalize(path).replace(/^\/+/, '');

// JSZip's own wording, which reads like an application bug, for a member
// whose inflated size is not the size the archive records.
const JSZIP_SIZE_MISMATCH = 'Bug : uncompressed data size mismatch';

const plainZipError = (error: unknown) =>
  error instanceof Error && error.message === JSZIP_SIZE_MISMATCH
    ? new Error(
        'The archive is corrupt: a member does not inflate to the size the archive records'
      )
    : error;

export async function extractFilesFromZip(zipFile: File): Promise<FileEntry[]> {
  const zip = await JSZip.loadAsync(zipFile);
  const promises: Promise<File>[] = [];
  const paths: string[] = [];
  zip.forEach((relPath, file) => {
    const fileName = basename(file.name);
    if (!file.dir && !isIgnoredFileName(fileName)) {
      const path = dirname(file.name);
      const fileEntry = zip.file(file.name);
      if (fileEntry) {
        promises.push(
          fileEntry.async('blob').then(
            (blob) =>
              new File([blob], fileName, {
                lastModified: file.date.getTime(),
              }),
            (error) => {
              throw plainZipError(error);
            }
          )
        );
        paths.push(path);
      }
    }
  });

  return Promise.all(promises).then((files) => {
    return files.map((file, index) => {
      return {
        file,
        archivePath: `${paths[index]}/${file.name}`,
      };
    });
  });
}
