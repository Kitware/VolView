import { describe, expect, it } from 'vitest';
import { CachedStreamFetcher } from '@/src/core/streaming/cachedStreamFetcher';
import downloadStream from '@/src/io/import/processors/downloadStream';

describe('downloadStream', () => {
  it('records the uri as provenance without its fetcher', async () => {
    const uri = 'https://example.test/volume.nrrd';
    const fetcher = new CachedStreamFetcher(uri, {
      fetch: async () => new Response('volume bytes'),
    });

    const result = await downloadStream({
      type: 'uri',
      uri,
      name: 'volume.nrrd',
      mime: 'application/octet-stream',
      fetcher,
    });

    expect(result).toStrictEqual({
      type: 'intermediate',
      dataSources: [
        {
          type: 'file',
          file: expect.any(File),
          fileType: 'application/octet-stream',
          parent: {
            type: 'uri',
            uri,
            name: 'volume.nrrd',
            mime: 'application/octet-stream',
          },
        },
      ],
    });
  });
});
