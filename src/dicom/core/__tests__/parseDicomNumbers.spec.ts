import { describe, expect, it } from 'vitest';
import { dicomNumberParts, parseDicomNumbers } from '../utils';

describe('parseDicomNumbers', () => {
  it.each([
    ['1', [1]],
    ['-1.5\\+2\\.5\\3.', [-1.5, 2, 0.5, 3]],
    ['1e3\\-2E-1', [1000, -0.2]],
    [' 0.5 \\ 0.75\0', [0.5, 0.75]],
  ])('reads %j', (text, values) => {
    expect(parseDicomNumbers(text)).toEqual(values);
  });

  it.each([
    undefined,
    '',
    '  \0',
    '1\\\\3',
    '1\\2\\',
    '1\\ \\3',
    '0x10',
    '1\\0b1',
    'Infinity',
    '-Infinity',
    'NaN',
    '1e400',
    '1 2',
  ])('reads %j as no numbers', (text) => {
    expect(parseDicomNumbers(text)).toBeUndefined();
  });

  it('reads only the leading parts within a limit', () => {
    expect(parseDicomNumbers('0.5\\0.75\\', 2)).toEqual([0.5, 0.75]);
    expect(parseDicomNumbers('0.5\\bad\\2', 2)).toBeUndefined();
  });
});

describe('dicomNumberParts', () => {
  it.each([
    ['0.5\\0.75', [0.5, 0.75]],
    ['0x10\\0.75', [NaN, 0.75]],
    ['0.5\\Infinity', [0.5, NaN]],
    ['1e400\\2', [NaN, 2]],
    [' \\2\\', [NaN, 2, NaN]],
    ['', [NaN]],
    [undefined, [NaN]],
  ])('reads each part of %j alone', (text, parts) => {
    expect(dicomNumberParts(text)).toEqual(parts);
  });

  it('reads only the leading parts within a limit', () => {
    expect(dicomNumberParts('0.5\\bad\\2', 2)).toEqual([0.5, NaN]);
  });
});
