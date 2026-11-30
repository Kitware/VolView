declare module 'dcmjs' {
  export type DicomTag = {
    toCleanString(): string;
  };

  /** `vr` and `values` are `0` for the element a read stopped at. */
  export type DicomElement = {
    tag: DicomTag;
    vr: { type: string } | 0;
    values: unknown;
    rawValues: unknown;
  };

  export type DicomReadOptions = {
    untilTag?: string;
    includeUntilTagValue?: boolean;
    forceStoreRaw?: boolean;
  };

  export type DicomStringDecoder = {
    decode(view: ArrayBufferView): string;
  };

  /**
   * The buffers behind a stream: buffer i holds `lengths[i]` bytes from
   * `offsets[i]`, and no read reaches `byteLength`.
   */
  export type DicomStreamView = {
    readonly buffers: ArrayBuffer[];
    byteLength: number;
    offsets: number[];
    lengths: number[];
  };

  export type DicomReadStream = {
    readonly view: DicomStreamView;
    offset: number;
    readonly endOffset: number;
    reset(): DicomReadStream;
    end(): boolean;
    increment(count: number): void;
    setEndian(littleEndian: boolean): void;
    readVR(): string;
    readUint16(): number;
    readUint32(): number;
    setDecoder(decoder: DicomStringDecoder): void;
    more(length: number): DicomReadStream;
    slice(start: number, end: number): ArrayBuffer;
  };

  export type DicomDataElement = {
    Value: unknown[];
  };

  const dcmjs: {
    data: {
      DicomMetaDictionary: {
        dictionary: Record<string, { vr: string; name?: string } | undefined>;
      };
      ReadBufferStream: new (
        buffer: ArrayBuffer | DicomReadStream,
        littleEndian?: boolean,
        options?: { start?: number; stop?: number }
      ) => DicomReadStream;
      DeflatedReadBufferStream: new (
        stream: DicomReadStream
      ) => DicomReadStream;
      DicomMessage: {
        readFile(buffer: ArrayBuffer): {
          dict: Record<string, DicomDataElement | undefined>;
          write(): ArrayBuffer;
        };
        _readTag(
          stream: DicomReadStream,
          syntax: string,
          options?: DicomReadOptions
        ): DicomElement;
        _normalizeSyntax(syntax: string): string;
      };
    };
  };

  export default dcmjs;
}
