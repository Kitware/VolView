import ByteDeque from './byteDeque';
import { dataViewOf } from '../utils';

/** Reads values off a byte stream that a generator's caller feeds chunk by chunk. */
export default class StreamingByteReader {
  private leftover = new ByteDeque();
  private pos = 0;

  get position() {
    return this.pos;
  }

  /** Seeks along the byte stream. No negative values. */
  *seek(offset: number) {
    if (offset < 0) {
      throw new Error('Offset must not be negative');
    }

    while (this.leftover.size < offset) {
      this.leftover.pushEnd(yield);
    }

    this.leftover.eraseStart(offset);
    this.pos += offset;
  }

  /** Reads a number of bytes, as a view of a fed chunk when one holds them all. */
  *read(
    length: number,
    { peek = false } = {}
  ): Generator<undefined, Uint8Array, Uint8Array> {
    if (length < 0) {
      throw new Error('Length must not be negative');
    }
    if (length === 0) return new Uint8Array();

    while (this.leftover.size < length) {
      this.leftover.pushEnd(yield);
    }

    if (peek) return this.leftover.peekStart(length);
    this.pos += length;
    return this.leftover.popStart(length);
  }

  *readUint32({ littleEndian = false } = {}) {
    const bytes = yield* this.read(4);
    return dataViewOf(bytes).getUint32(0, littleEndian);
  }
}
