import { Skip } from '@/src/utils/evaluateChain';
import { CachedStreamFetcher } from '@/src/core/streaming/cachedStreamFetcher';
import { useDicomRuntimeStore } from '@/src/store/dicom-runtime';
import { ImportHandler, asIntermediateResult } from '@/src/io/import/common';
import { canFetchUrl } from '@/src/utils/fetch';
import { extractFilenameFromContentDisposition } from '@/src/utils/parseContentDispositionHeader';
import { basename } from '@/src/utils/path';

const openUriStream: ImportHandler = async (dataSource, context) => {
  if (dataSource.type !== 'uri' || !canFetchUrl(dataSource.uri)) {
    return Skip;
  }

  if (dataSource.fetcher?.connected) {
    return Skip;
  }

  const fetcher = new CachedStreamFetcher(dataSource.uri, {
    fetch: useDicomRuntimeStore().runtime.fetch,
  });

  await fetcher.connect();

  const filenameFromHeader = extractFilenameFromContentDisposition(
    fetcher.contentDisposition
  );

  // Only use Content-Disposition if current name lacks an extension
  // (indicating it's likely auto-derived from URL like "download" or "getImage")
  const hasExtension = basename(dataSource.name).lastIndexOf('.') > 0;
  const finalName =
    !hasExtension && filenameFromHeader ? filenameFromHeader : dataSource.name;

  // ensure we close the connection on completion
  context?.onCleanup?.(() => {
    fetcher.close();
  });

  return asIntermediateResult([
    {
      ...dataSource,
      name: finalName,
      fetcher,
    },
  ]);
};

export default openUriStream;
