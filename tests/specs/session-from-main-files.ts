import * as fs from 'node:fs';
import * as path from 'node:path';
import { inflateSync } from 'node:zlib';
import JSZip from 'jszip';
import type { Grid } from '@/src/io/state-file/savedGrid';

export type SavedShape = {
  kind: string;
  slice: number;
  frame?: number;
  frameOfReference: { planeOrigin: number[]; planeNormal: number[] };
  points: number[][];
};

/**
 * What a saved session holds for its one image: the grid it recorded, if any,
 * and everything placed on that image. Shapes keep their world coordinates and
 * masks list their voxels as indices into the image, so two sessions on
 * coinciding grids that agree here hold the same things on the same voxels.
 */
export type SavedScene = {
  grid?: Grid;
  shapes: SavedShape[];
  crop?: Record<string, number[]>;
  /** Per 2D view showing the image: its slice and window. */
  views: Record<string, { slice?: number; width?: number; level?: number }>;
  /** Per segment: its voxels as `i,j,k` indices into the image, sorted. */
  masks: Record<string, string[]>;
};

const BYTES: Record<string, number> = {
  Int8: 1,
  UInt8: 1,
  Int16: 2,
  UInt16: 2,
  Int32: 4,
  UInt32: 4,
  Float32: 4,
  Float64: 8,
};

const attribute = (tag: string, name: string) =>
  new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];

const numbersOf = (text: string | undefined) =>
  (text ?? '').trim().split(/\s+/).map(Number);

/** A binary data array as VTK XML writes it: base64, zlib blocks, a header. */
export function inflateArray(text: string, wordBytes: number) {
  const word = (buffer: Buffer, at: number) =>
    wordBytes === 8
      ? Number(buffer.readBigUInt64LE(at * 8))
      : buffer.readUInt32LE(at * 4);
  const blocks = word(
    Buffer.from(text.slice(0, 4 * Math.ceil(wordBytes / 3)), 'base64'),
    0
  );
  const headerLength = 4 * Math.ceil(((3 + blocks) * wordBytes) / 3);
  const header = Buffer.from(text.slice(0, headerLength), 'base64');
  const data = Buffer.from(text.slice(headerLength), 'base64');
  let offset = 0;
  return Buffer.concat(
    Array.from({ length: blocks }, (_, at) => {
      const length = word(header, 3 + at);
      const block = inflateSync(data.subarray(offset, offset + length));
      offset += length;
      return block;
    })
  );
}

/** The voxels a VTI mask marks, as indices into its image from `extent`. */
function maskVoxels(xml: string, extent: number[]) {
  const file = /<VTKFile[^>]*>/.exec(xml)![0];
  if (attribute(file, 'compressor') !== 'vtkZLibDataCompressor')
    throw new Error('Expected a zlib-compressed VTI mask');
  const wordBytes = attribute(file, 'header_type') === 'UInt64' ? 8 : 4;
  const [x0, x1, y0, y1] = numbersOf(
    attribute(/<ImageData[^>]*>/.exec(xml)![0], 'WholeExtent')
  );
  const pointData = /<PointData([^>]*)>([\s\S]*?)<\/PointData>/.exec(xml)!;
  const arrays = [
    ...pointData[2].matchAll(/<DataArray([^>]*)>([^<]*)<\/DataArray>/g),
  ];
  const scalars =
    arrays.find(
      ([, tag]) => attribute(tag, 'Name') === attribute(pointData[1], 'Scalars')
    ) ?? arrays[arrays.length - 1];
  const size = BYTES[attribute(scalars[1], 'type') ?? 'UInt8'];
  const values = inflateArray(scalars[2].trim(), wordBytes);
  const [columns, rows] = [x1 - x0 + 1, y1 - y0 + 1];
  const marked: string[] = [];
  for (let at = 0; at < values.length / size; at++) {
    if (!values.subarray(at * size, (at + 1) * size).some(Boolean)) continue;
    const i = extent[0] + (at % columns);
    const j = extent[2] + (Math.floor(at / columns) % rows);
    const k = extent[4] + Math.floor(at / (columns * rows));
    marked.push(`${i},${j},${k}`);
  }
  return marked.sort();
}

const shapesOf = (manifest: any): SavedShape[] => {
  const tools = manifest.tools ?? {};
  const shape = (kind: string, tool: any, points: number[][]) => ({
    kind,
    slice: tool.slice,
    ...(tool.frame === undefined ? {} : { frame: tool.frame }),
    frameOfReference: tool.frameOfReference,
    points,
  });
  const ends = (tool: any) => [tool.firstPoint, tool.secondPoint];
  return [
    ...(tools.rulers?.tools ?? []).map((t: any) => shape('ruler', t, ends(t))),
    ...(tools.rectangles?.tools ?? []).map((t: any) =>
      shape('rectangle', t, ends(t))
    ),
    ...(tools.polygons?.tools ?? []).map((t: any) =>
      shape('polygon', t, t.points)
    ),
  ];
};

/**
 * Zips a session kept unpacked in `directory`, every file under it an archive
 * member at its path relative to `directory`.
 */
export function packSession(directory: string) {
  const zip = new JSZip();
  fs.readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      path.relative(directory, path.join(entry.parentPath, entry.name))
    )
    .sort()
    .forEach((member) =>
      zip.file(
        member.split(path.sep).join('/'),
        fs.readFileSync(path.join(directory, member))
      )
    );
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
}

/** Reads the scene of a session file, or its bytes, that holds one image. */
export async function readSavedScene(
  session: string | Uint8Array
): Promise<SavedScene> {
  const zip = await JSZip.loadAsync(
    typeof session === 'string' ? fs.readFileSync(session) : session
  );
  const manifest = JSON.parse(await zip.file('manifest.json')!.async('string'));
  const [dataset] = manifest.datasets;
  const views = Object.fromEntries(
    Object.values(manifest.viewByID ?? {})
      .filter((view: any) => view.type === '2D' && view.dataID === dataset.id)
      .map((view: any) => {
        const config = view.config?.[dataset.id] ?? {};
        return [
          view.name,
          {
            slice: config.slice?.slice,
            width: config.window?.width,
            level: config.window?.level,
          },
        ];
      })
  );
  const segments = (manifest.imageSegments ?? []).flatMap(
    (entry: any) => entry.segments
  );
  const masks = Object.fromEntries(
    await Promise.all(
      segments
        .filter((segment: any) => segment.labelmap)
        .map(async ({ name, labelmap }: any) => [
          name,
          maskVoxels(
            await zip.file(labelmap.path)!.async('string'),
            labelmap.extent
          ),
        ])
    )
  );
  return {
    grid: dataset.grid,
    shapes: shapesOf(manifest),
    crop: manifest.tools?.crop?.[dataset.id],
    views,
    masks,
  };
}
