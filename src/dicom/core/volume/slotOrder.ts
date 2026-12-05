/** A run of slices from `slot`, one per frame. */
export type SliceSpan = Readonly<{ slot: number; frames: number }>;

/**
 * Where a span first comes in load order around slice `center`: the center
 * first, then outward at halving strides, so a partly loaded volume samples
 * its whole extent evenly. Ties go to the nearer slice, then the lower one.
 * Lower ranks load first. Offsets must stay below 2^32.
 */
export function loadRank({ slot, frames }: SliceSpan, center: number) {
  const last = slot + frames - 1;
  if (slot <= center && center <= last) return 0;
  const below = last < center;
  const low = below ? center - last : slot - center;
  const high = below ? center - slot : last - center;
  // The one offset in [low, high] divisible by the largest power of two.
  const bit = 31 - Math.clz32((low - 1) ^ high);
  const stride = 2 ** bit;
  const offset = Math.floor(high / stride) * stride;
  return ((32 - bit) * 2 ** 32 + offset) * 2 + (below ? 0 : 1);
}

const centerOf = (focus: number) =>
  Number.isFinite(focus) ? Math.round(focus) : 0;

/**
 * Indexes of `spans` in load order around a focus that may move between
 * takes. Adding, removing and taking cost O(log n); a moved focus reorders
 * the queue once, in O(n).
 */
export function createLoadQueue(spans: readonly SliceSpan[]) {
  const heap: number[] = [];
  const positions = new Int32Array(spans.length).fill(-1);
  const ranks = new Float64Array(spans.length);
  let center = 0;

  const place = (position: number, index: number) => {
    heap[position] = index;
    positions[index] = position;
  };
  const before = (a: number, b: number) => ranks[heap[a]] < ranks[heap[b]];
  const swap = (a: number, b: number) => {
    const index = heap[a];
    place(a, heap[b]);
    place(b, index);
  };
  const up = (start: number) => {
    let position = start;
    while (position > 0) {
      const parent = (position - 1) >> 1;
      if (!before(position, parent)) return;
      swap(position, parent);
      position = parent;
    }
  };
  const down = (start: number) => {
    let position = start;
    for (;;) {
      const left = position * 2 + 1;
      const right = left + 1;
      let first = position;
      if (left < heap.length && before(left, first)) first = left;
      if (right < heap.length && before(right, first)) first = right;
      if (first === position) return;
      swap(position, first);
      position = first;
    }
  };

  const refocus = (focus: number) => {
    const next = centerOf(focus);
    if (next === center) return;
    center = next;
    heap.forEach((index) => {
      ranks[index] = loadRank(spans[index], center);
    });
    for (let position = (heap.length >> 1) - 1; position >= 0; position -= 1)
      down(position);
  };

  const remove = (index: number) => {
    const position = positions[index];
    if (position === -1) return;
    positions[index] = -1;
    const last = heap.pop()!;
    if (position === heap.length) return;
    place(position, last);
    up(position);
    down(positions[last]);
  };

  return {
    get size() {
      return heap.length;
    },
    has: (index: number) => positions[index] !== -1,
    add: (index: number) => {
      if (positions[index] !== -1) return;
      ranks[index] = loadRank(spans[index], center);
      place(heap.length, index);
      up(heap.length - 1);
    },
    remove,
    /** The first index in load order around `focus`, removed; undefined when empty. */
    take: (focus: number) => {
      refocus(focus);
      const [first] = heap;
      if (first !== undefined) remove(first);
      return first;
    },
  };
}
