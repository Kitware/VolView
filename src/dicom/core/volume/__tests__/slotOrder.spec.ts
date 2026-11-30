import { describe, expect, it } from 'vitest';
import { createLoadQueue, type SliceSpan } from '../slotOrder';

const range = (count: number) => Array.from({ length: count }, (_, i) => i);

const singles = (slots: number[]) => slots.map((slot) => ({ slot, frames: 1 }));

/** Takes until nothing is queued, as a loader with one decode slot would. */
const drain = (spans: SliceSpan[], focus: number | (() => number)) => {
  const queue = createLoadQueue(spans);
  spans.forEach((_, index) => queue.add(index));
  const focusNow = typeof focus === 'number' ? () => focus : focus;
  const order: number[] = [];
  for (
    let index = queue.take(focusNow());
    index !== undefined;
    index = queue.take(focusNow())
  )
    order.push(spans[index].slot);
  return order;
};

describe('createLoadQueue', () => {
  it('takes the focus, then halving strides outward from it', () => {
    expect(drain(singles(range(17)), 8)).toEqual([
      8, 0, 16, 4, 12, 6, 10, 2, 14, 7, 9, 5, 11, 3, 13, 1, 15,
    ]);
  });

  it('samples coarsely around a focus near one end', () => {
    expect(drain(singles(range(10)), 1)).toEqual([
      1, 9, 5, 3, 7, 0, 2, 4, 6, 8,
    ]);
  });

  it('keeps the stride pattern around a focus that is already loaded', () => {
    expect(drain(singles([0, 2, 4, 6, 7, 9]), 3)).toEqual([7, 9, 2, 4, 0, 6]);
  });

  it('does not depend on the order spans were queued', () => {
    const spans = singles(range(33));
    expect(drain([...spans].reverse(), 20)).toEqual(drain(spans, 20));
  });

  it('takes the span holding the focus, then each span where the stride walk first reaches it', () => {
    const spans = [0, 4, 8, 12, 16].map((slot) => ({
      slot,
      frames: slot === 16 ? 2 : 4,
    }));

    expect(drain(spans, 9)).toEqual([8, 0, 16, 4, 12]);
  });

  it('reorders what is left around a focus that moves', () => {
    let taken = 0;
    const focus = () => (taken++ < 2 ? 4 : 7);

    expect(drain(singles(range(9)), focus)).toEqual([
      4, 0, 7, 3, 5, 1, 6, 8, 2,
    ]);
  });

  it('leaves out what was removed and takes it once added again', () => {
    const spans = singles(range(5));
    const queue = createLoadQueue(spans);
    spans.forEach((_, index) => queue.add(index));

    queue.remove(2);
    expect(queue.take(2)).toBe(0);
    queue.add(2);

    expect([queue.take(2), queue.take(2), queue.take(2)]).toEqual([2, 4, 1]);
    expect(queue.size).toBe(1);
  });

  it('keeps load order when a span is removed from inside the queue and added again', () => {
    const spans = singles(range(7));
    const queue = createLoadQueue(spans);
    spans.forEach((_, index) => queue.add(index));

    expect(queue.take(3)).toBe(3);
    queue.remove(6);
    queue.add(6);

    const order = Array.from({ length: queue.size }, () => queue.take(3));
    expect(order).toEqual([1, 5, 2, 4, 0, 6]);
  });

  it('is total: nothing queued, fractional and non-finite focus', () => {
    expect(createLoadQueue([]).take(3)).toBeUndefined();
    expect(drain(singles([0, 5, 9]), 4.6)[0]).toBe(5);
    expect(drain(singles([3, 2]), Number.NaN)[0]).toBe(2);
  });
});
