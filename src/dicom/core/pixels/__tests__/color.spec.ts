import { describe, expect, it } from 'vitest';
import { planesAsInterleaved } from '../color';

describe('planesAsInterleaved', () => {
  it('takes one sample from each plane for every pixel', () => {
    const planes = Uint8Array.from([1, 2, 30, 40, 250, 200]);

    expect(Array.from(planesAsInterleaved(planes, 3, 1))).toEqual([
      1, 30, 250, 2, 40, 200,
    ]);
  });
});
