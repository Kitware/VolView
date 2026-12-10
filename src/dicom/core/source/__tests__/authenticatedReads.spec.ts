// @vitest-environment node
import http from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { fromUrl, readBytes } from '@/src/dicom/core/source/byteSource';
import { createRequestPool } from '@/src/dicom/core/runtime/requestPool';
import {
  createDicomRuntime,
  type DicomRuntime,
} from '@/src/dicom/core/runtime/createDicomRuntime';
import { readInstance } from '@/src/dicom/core/instance/readInstance';
import {
  loadVolume,
  type VolumeUpdate,
} from '@/src/dicom/core/volume/loadVolume';
import { allocated } from '@/src/dicom/core/volume/__tests__/volumeFixture';
import { $fetch, deleteGlobalHeader, setGlobalHeader } from '@/src/utils/fetch';
import { nativePixelDicom } from '@/tests/nativePixelDicom';

/*
 * The core reads with whatever fetch it is given. The app gives it $fetch,
 * which adds the global headers, so every DICOM read the app makes, ranged
 * pixel reads and their retries included, must carry them.
 */

type Logged = { range?: string; authorization?: string; status: number };

const multiframe = nativePixelDicom({
  rows: 64,
  columns: 64,
  frames: 8,
  sopClassUid: '1.2.840.10008.5.1.4.1.1.2',
});
const plain = Uint8Array.from({ length: 4096 }, (_, i) => i % 251);
const files: Record<string, Uint8Array> = {
  'mf.dcm': multiframe,
  'plain.bin': plain,
};

let log: Logged[] = [];
let attempts: Record<string, number> = {};
let server: http.Server;
let base = '';

// Serves files by name, honoring a Range; ?fail=N answers 503 to the first N
// requests for that URL.
const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
  const url = new URL(req.url!, base);
  const entry: Logged = {
    range: req.headers.range,
    authorization: req.headers.authorization,
    status: 0,
  };
  log.push(entry);
  const send = (status: number, body?: Uint8Array, headers = {}) => {
    entry.status = status;
    res.writeHead(status, headers);
    res.end(body ? Buffer.from(body) : undefined);
  };

  const key = `${url.pathname}${url.search}`;
  attempts[key] = (attempts[key] ?? 0) + 1;
  if (attempts[key] <= Number(url.searchParams.get('fail') ?? '0')) {
    send(503);
    return;
  }
  const bytes = files[url.pathname.split('/').pop()!];
  if (!bytes) {
    send(404);
    return;
  }
  const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
  if (match) {
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) + 1 : bytes.length;
    send(206, bytes.subarray(start, end), {
      'content-range': `bytes ${start}-${end - 1}/${bytes.length}`,
    });
    return;
  }
  send(200, bytes, { 'content-length': String(bytes.length) });
};

beforeAll(async () => {
  server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as { port: number };
  base = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => {
    server.close(resolve);
  });
});

const runtimes: DicomRuntime[] = [];
afterEach(() => {
  runtimes.splice(0).forEach((runtime) => runtime.dispose());
  deleteGlobalHeader('Authorization');
  log = [];
  attempts = {};
});

const appRuntime = () => {
  const runtime = createDicomRuntime({ fetch: $fetch, decodeConcurrency: 1 });
  runtimes.push(runtime);
  return runtime;
};

const errorsOf = async (updates: AsyncIterable<VolumeUpdate>) => {
  const errors: string[] = [];
  for await (const update of updates)
    if ('error' in update) errors.push(update.error.message);
  return errors;
};

/** Reads the header from `headerPath`, then loads pixels from `pixelPath`. */
const loadFromUrl = async (
  headerPath: string,
  pixelPath = headerPath,
  retryDelay = () => 0
) => {
  const runtime = appRuntime();
  const signal = new AbortController().signal;
  const header = fromUrl(`${base}${headerPath}`, {
    fetch: runtime.fetch,
    name: 'mf.dcm',
  });
  const instance = await readInstance(header, signal);
  const headerRequests = log.length;
  const source = fromUrl(`${base}${pixelPath}`, {
    fetch: runtime.fetch,
    name: 'mf.dcm',
  });
  const volume = allocated([{ ...instance, source }]);
  const errors = await errorsOf(
    loadVolume(volume, { runtime, signal, retryDelay })
  );
  return { errors, pixelLog: log.slice(headerRequests) };
};

describe('DICOM reads through the app fetch', () => {
  it('send the global headers on a ranged read through the pool', async () => {
    setGlobalHeader('Authorization', 'Bearer token-1');
    const pool = createRequestPool(4, $fetch);
    const source = fromUrl(`${base}/f/plain.bin`, { fetch: pool.fetch });

    const bytes = await readBytes(source, new AbortController().signal, {
      start: 100,
      end: 200,
    });

    expect(Array.from(bytes)).toEqual(Array.from(plain.subarray(100, 200)));
    expect(log).toEqual([
      {
        range: 'bytes=100-199',
        authorization: 'Bearer token-1',
        status: 206,
      },
    ]);
  });

  it('send the global headers on every header and pixel read', async () => {
    setGlobalHeader('Authorization', 'Bearer token-2');

    const { errors, pixelLog } = await loadFromUrl('/f/mf.dcm');

    expect(errors).toEqual([]);
    expect(pixelLog.length).toBeGreaterThan(0);
    expect(pixelLog.every(({ range }) => range)).toBe(true);
    expect(log.every((e) => e.authorization === 'Bearer token-2')).toBe(true);
  });

  it('send the current global headers on each retry of a pixel read', async () => {
    setGlobalHeader('Authorization', 'Bearer old');
    let retries = 0;

    const { errors, pixelLog } = await loadFromUrl(
      '/f/mf.dcm',
      '/f/mf.dcm?fail=2',
      () => {
        retries += 1;
        setGlobalHeader('Authorization', `Bearer new-${retries}`);
        return 0;
      }
    );

    expect(errors).toEqual([]);
    expect(pixelLog.slice(0, 3)).toEqual([
      { range: expect.any(String), authorization: 'Bearer old', status: 503 },
      { range: expect.any(String), authorization: 'Bearer new-1', status: 503 },
      { range: expect.any(String), authorization: 'Bearer new-2', status: 206 },
    ]);
    expect(pixelLog.every(({ authorization }) => authorization)).toBe(true);
  });
});
