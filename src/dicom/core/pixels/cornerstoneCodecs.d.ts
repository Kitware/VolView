declare module '@cornerstonejs/codec-openjph' {
  import type { EmbindDecoder } from '@/src/dicom/core/pixels/embindFrames';

  export type FrameInfo = {
    width: number;
    height: number;
    bitsPerSample: number;
    componentCount: number;
    isSigned: boolean;
    isUsingColorTransform: boolean;
  };

  export type HTJ2KEncoder = {
    getDecodedBuffer(frameInfo: FrameInfo): Uint8Array;
    encode(): void;
    getEncodedBuffer(): Uint8Array;
    delete(): void;
  };

  export type OpenJphModule = {
    HTJ2KDecoder: new () => EmbindDecoder;
    HTJ2KEncoder: new () => HTJ2KEncoder;
  };

  const createOpenJph: (options?: {
    locateFile?: (path: string) => string;
  }) => Promise<OpenJphModule>;
  export default createOpenJph;
}

declare module '@cornerstonejs/codec-charls/decodewasmjs' {
  import type { EmbindDecoder } from '@/src/dicom/core/pixels/embindFrames';

  const createCharLs: (options?: {
    locateFile?: (path: string) => string;
  }) => Promise<{ JpegLSDecoder: new () => EmbindDecoder }>;
  export default createCharLs;
}

declare module '@cornerstonejs/codec-openjpeg/decodewasmjs' {
  import type { EmbindDecoder } from '@/src/dicom/core/pixels/embindFrames';

  const createOpenJpeg: (options?: {
    locateFile?: (path: string) => string;
  }) => Promise<{ J2KDecoder: new () => EmbindDecoder }>;
  export default createOpenJpeg;
}

// The build with an encoder, which takes the same calls as OpenJPH's.
declare module '@cornerstonejs/codec-openjpeg/wasmjs' {
  import type { HTJ2KEncoder } from '@cornerstonejs/codec-openjph';

  const createOpenJpeg: () => Promise<{ J2KEncoder: new () => HTJ2KEncoder }>;
  export default createOpenJpeg;
}

declare module '@cornerstonejs/codec-libjpeg-turbo-8bit/decodewasmjs' {
  import type { EmbindDecoder } from '@/src/dicom/core/pixels/embindFrames';

  const createLibJpegTurbo: (options?: {
    locateFile?: (path: string) => string;
  }) => Promise<{ JPEGDecoder: new () => EmbindDecoder }>;
  export default createLibJpegTurbo;
}

// The build with an encoder, which tests use to write JPEG Baseline frames.
declare module '@cornerstonejs/codec-libjpeg-turbo-8bit/wasmjs' {
  import type { HTJ2KEncoder } from '@cornerstonejs/codec-openjph';

  export type JpegEncoder = HTJ2KEncoder & {
    setQuality(quality: number): void;
    setProgressive(progressive: boolean): void;
  };

  const createLibJpegTurbo: () => Promise<{
    JPEGEncoder: new () => JpegEncoder;
  }>;
  export default createLibJpegTurbo;
}

declare module '@cornerstonejs/codec-libjpeg-turbo-12bit' {
  import type { EmbindDecoder } from '@/src/dicom/core/pixels/embindFrames';

  const createLibJpegTurbo12: () => Promise<{
    JPEGDecoder: new () => EmbindDecoder;
  }>;
  export default createLibJpegTurbo12;
}
