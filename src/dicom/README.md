# Browser DICOM module

Reads DICOM instances from Blobs or URLs, groups them into collections and
loads their pixels in the browser. It is VolView source, not a package: import
each name from the file that defines it.

## Layout

| Directory          | Holds                                                                    |
| ------------------ | ------------------------------------------------------------------------ |
| `core/source`      | byte sources for Blobs and URLs, HTTP range handling                     |
| `core/header`      | the streaming reader that finds Pixel Data and the header parser over it |
| `core/metadata`    | datasets, tags, functional groups, rescale, spacing, ultrasound regions  |
| `core/instance`    | `readInstance`                                                           |
| `core/collections` | header facts, collection planning and the registry                       |
| `core/volume`      | allocation, pixel formats, validation and `loadVolume`                   |
| `core/pixels`      | decoders, the decoder table, frame index, encapsulated frames            |
| `core/runtime`     | the runtime, its request pool, metadata workers and codec decoders       |
| `vtk`              | the vtk.js image and slice thumbnails                                    |

`core` imports no Vue, Pinia, vtk.js, itk-wasm or VolView application code.
`eslint.config.js` enforces it.

## Rules

- Only the runtime from `createDicomRuntime` holds resources and has
  `dispose()`. Everything else is a plain value; importing a file starts no
  worker and touches no DOM.
- Every asynchronous operation takes an `AbortSignal`, and aborting it is the
  whole of cancellation.
- A `ByteSource` holds nothing between reads, so a URL must serve the same
  bytes to every request.
- `registerInstances` is a pure reducer: keep the state it returns to commit
  an import, drop it to abandon one.
- Decoders keep MONOCHROME1 stored values; displays invert them.

## Tests

Unit tests sit in `__tests__` beside the code. The `dicom-*.e2e.ts` specs run
against generated instances and the public corpora described in
`tests/fixtures/dicom-pages/reference/README.md`.
