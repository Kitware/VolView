/** Color planes stored one after another as interleaved samples. */
export function planesAsInterleaved(
  planes: Uint8Array,
  components: number,
  bytesPerSample: number
) {
  const pixels = planes.length / (components * bytesPerSample);
  const samples = new Uint8Array(planes.length);
  for (let component = 0; component < components; component += 1)
    for (let pixel = 0; pixel < pixels; pixel += 1) {
      const from = (component * pixels + pixel) * bytesPerSample;
      const to = (pixel * components + component) * bytesPerSample;
      for (let byte = 0; byte < bytesPerSample; byte += 1)
        samples[to + byte] = planes[from + byte];
    }
  return samples;
}
