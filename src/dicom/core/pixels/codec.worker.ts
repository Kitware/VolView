import * as Comlink from 'comlink';
import createCharLs from '@cornerstonejs/codec-charls/decodewasmjs';
import charLsWasmUrl from '@cornerstonejs/codec-charls/decodewasm?url';
import createLibJpegTurbo from '@cornerstonejs/codec-libjpeg-turbo-8bit/decodewasmjs';
import libJpegTurboWasmUrl from '@cornerstonejs/codec-libjpeg-turbo-8bit/decodewasm?url';
import createOpenJpeg from '@cornerstonejs/codec-openjpeg/decodewasmjs';
import openJpegWasmUrl from '@cornerstonejs/codec-openjpeg/decodewasm?url';
import createOpenJph from '@cornerstonejs/codec-openjph';
import openJphWasmUrl from '@cornerstonejs/codec-openjph/wasm?url';
import {
  decodeCodecFrames,
  type CodecJob,
  type CodecName,
  type CodecWorkerJob,
  type FrameCodec,
} from './codecFrames';
import { embindFrameCodec } from './embindFrames';
import { jpeg2000FrameCodec, jpeg2000StatedShape } from './jpeg2000Frame';
import { asStoredRgb, jpegPrecision, jpegStatedShape } from './jpegFrame';
import { jpegLosslessFrameCodec } from './jpegLosslessFrame';
import { decodeDeflatedJob } from './deflatedJob';
import { decodeNativeFramesJob } from './nativeFrame';
import { rleFrameCodec } from './rleFrame';

/** Loads on first use and keeps the result; a failed load is tried again. */
const lazily = <T>(load: () => Promise<T>) => {
  let loaded: Promise<T> | undefined;
  return () =>
    (loaded ??= load().catch((error) => {
      loaded = undefined;
      throw error;
    }));
};

const openJph = lazily(() =>
  createOpenJph({ locateFile: () => openJphWasmUrl })
);
const openJpeg = lazily(() =>
  createOpenJpeg({ locateFile: () => openJpegWasmUrl })
);
const charLs = lazily(() => createCharLs({ locateFile: () => charLsWasmUrl }));
const libJpegTurbo = lazily(() =>
  createLibJpegTurbo({ locateFile: () => libJpegTurboWasmUrl })
);

// A single file build that embeds its WASM, started for the first 12 bit stream.
const libJpegTurbo12 = lazily(async () =>
  (await import('@cornerstonejs/codec-libjpeg-turbo-12bit')).default()
);

/** libjpeg-turbo builds read one sample depth each, which the stream states. */
async function jpegCodec({ frames: [first], shape }: CodecJob) {
  const twelveBit = (jpegPrecision(first) ?? 8) > 8;
  const { JPEGDecoder } = await (twelveBit ? libJpegTurbo12() : libJpegTurbo());
  return embindFrameCodec(JPEGDecoder, shape, {
    halvesView: twelveBit,
    statedShape: jpegStatedShape,
  });
}

const CODECS: Record<CodecName, (job: CodecJob) => Promise<FrameCodec>> = {
  htj2k: async ({ shape }) =>
    embindFrameCodec((await openJph()).HTJ2KDecoder, shape, {
      statedShape: jpeg2000StatedShape,
    }),
  jpeg: async (job) => {
    const decode = await jpegCodec(job);
    return job.photometricInterpretation === 'RGB'
      ? (frame) => decode(asStoredRgb(frame))
      : decode;
  },
  jpeg2000: async ({ shape }) =>
    jpeg2000FrameCodec(
      embindFrameCodec((await openJpeg()).J2KDecoder, shape, {
        statedShape: jpeg2000StatedShape,
      })
    ),
  jpegLossless: async ({ shape }) => jpegLosslessFrameCodec(shape),
  jpegLs: async ({ shape }) =>
    embindFrameCodec((await charLs()).JpegLSDecoder, shape, {
      statedShape: jpegStatedShape,
    }),
  rle: async ({ shape }) => rleFrameCodec(shape),
};

const api = {
  async decode(job: CodecWorkerJob) {
    const pixels =
      job.codec === 'native'
        ? decodeNativeFramesJob(job)
        : job.codec === 'deflated'
          ? await decodeDeflatedJob(job)
          : decodeCodecFrames(await CODECS[job.codec](job), job);
    return Comlink.transfer(pixels, [pixels.data.buffer]);
  },
};

export type CodecWorker = typeof api;

Comlink.expose(api);
