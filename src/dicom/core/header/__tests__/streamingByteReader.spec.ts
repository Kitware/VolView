import StreamingByteReader from '../streamingByteReader';
import { asCoroutine } from '../../utils';
import { describe, it, expect } from 'vitest';

describe('StreamingByteReader', () => {
  it('read() should handle small chunks', () => {
    const reader = new StreamingByteReader();
    const coro = asCoroutine(reader.read(10));

    let result = coro(new Uint8Array([1, 2, 3, 4, 5]));
    expect(result.done).to.be.false;

    result = coro(new Uint8Array([1, 2, 3, 4, 5]));
    expect(result.done).to.be.true;
    expect(result.value).to.eql(new Uint8Array([1, 2, 3, 4, 5, 1, 2, 3, 4, 5]));
  });

  it('read() should buffer large chunks', () => {
    const reader = new StreamingByteReader();
    const gen = reader.read(5);
    gen.next();

    let result = gen.next(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
    expect(result.done).to.be.true;
    expect(result.value).to.eql(new Uint8Array([1, 2, 3, 4, 5]));

    result = reader.read(5).next();
    expect(result.done).to.be.true;
    expect(result.value).to.eql(new Uint8Array([6, 7, 8, 9, 10]));
  });

  it.each([
    ['within a chunk', [[1, 2, 3, 4, 5, 6]]],
    [
      'across a chunk boundary',
      [
        [1, 2],
        [3, 4, 5, 6],
      ],
    ],
  ])('peeks and reads the same bytes %s', (_name, chunks) => {
    const reader = new StreamingByteReader();
    const feed = (gen: Generator<undefined, Uint8Array, Uint8Array>) => {
      const pending = [...chunks];
      let result = gen.next();
      while (!result.done) result = gen.next(Uint8Array.from(pending.shift()!));
      return Array.from(result.value);
    };

    const peeked = feed(reader.read(4, { peek: true }));
    const positionAfterPeek = reader.position;
    const read = reader.read(4).next();
    const rest = reader.read(2).next();

    expect(peeked).toEqual([1, 2, 3, 4]);
    expect(positionAfterPeek).toBe(0);
    expect(read.done && Array.from(read.value)).toEqual(peeked);
    expect(rest.done && Array.from(rest.value)).toEqual([5, 6]);
  });

  it('seek() should work', () => {
    const reader = new StreamingByteReader();
    const seekg = reader.seek(4);
    seekg.next();

    const seekres = seekg.next(new Uint8Array([1, 2, 3, 4, 5]));
    expect(seekres.done).to.be.true;
    expect(seekres.value).to.be.undefined;

    const readres = reader.read(1).next();
    expect(readres.done).to.be.true;
    expect(readres.value).to.eql(new Uint8Array([5]));
  });

  it('refuses a negative length and accepts 0', () => {
    const reader = new StreamingByteReader();

    expect(() => reader.read(-1).next()).toThrow('Length must not be negative');
    expect(reader.read(0).next()).toEqual({
      done: true,
      value: new Uint8Array(),
    });
  });
});
