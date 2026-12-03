import { describe, it, expect } from 'vitest';
import { settledQueue } from '@/src/utils/settledQueue';

class CountedPromise<T> extends Promise<T> {
  thenCalls = 0;

  static get [Symbol.species]() {
    return Promise;
  }

  then<A = T, B = never>(
    onFulfilled?: ((value: T) => A | PromiseLike<A>) | null,
    onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null
  ) {
    this.thenCalls += 1;
    return super.then(onFulfilled, onRejected);
  }
}

const deferred = <T>() => {
  let resolve: (value: T) => void = () => {};
  const promise = new CountedPromise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
};

const collect = async <T>(values: AsyncIterable<T>) => {
  const collected: T[] = [];
  for await (const value of values) collected.push(value);
  return collected;
};

describe('settledQueue', () => {
  it('attaches one reaction to each added promise', async () => {
    const items = Array.from({ length: 100 }, () => deferred<number>());
    const queue = settledQueue<number>();
    items.forEach(({ promise }) => queue.add(promise));

    const drained = collect(queue.drain());
    items.forEach(({ resolve }, i) => resolve(i));
    await drained;

    expect(items.map(({ promise }) => promise.thenCalls)).toEqual(
      items.map(() => 1)
    );
  });

  it('yields values in the order their promises settle', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map(() => deferred<string>());
    const queue = settledQueue<string>();
    [a, b, c].forEach(({ promise }) => queue.add(promise));

    const drained = collect(queue.drain());
    c.resolve('c');
    a.resolve('a');
    b.resolve('b');

    expect(await drained).toEqual(['c', 'a', 'b']);
  });

  it('yields a promise added while draining', async () => {
    const first = deferred<string>();
    const second = deferred<string>();
    const queue = settledQueue<string>();
    queue.add(first.promise);
    first.resolve('first');

    const drained: string[] = [];
    for await (const value of queue.drain()) {
      drained.push(value);
      if (value === 'first') {
        queue.add(second.promise);
        second.resolve('second');
      }
    }

    expect(drained).toEqual(['first', 'second']);
  });
});
