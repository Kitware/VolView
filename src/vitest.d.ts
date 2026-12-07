import 'vitest';

interface CustomMatchers<R = unknown> {
  toAlmostEqual: (val: any) => R;
}

declare module 'vitest' {
  // Assertion and AsymmetricMatchersContaining both extend Matchers.
  interface Matchers<R, T> extends CustomMatchers<R> {}
}
