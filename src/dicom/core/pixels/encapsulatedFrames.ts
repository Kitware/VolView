import type { PixelDataElement } from '../header/readDicomHeader';
import {
  ITEM_HEAD_LENGTH,
  ITEM_TAG,
  SEQUENCE_DELIMITER_TAG,
  UNDEFINED_LENGTH,
  isTag,
} from '../metadata/dicomLayout';
import { concatBytes, dataViewOf } from '../utils';

type Fragment = Readonly<{
  /** Offset of the item tag from the first fragment item, as offset tables count. */
  offset: number;
  bytes: Uint8Array;
}>;

type Item = Readonly<{ position: number; bytes: Uint8Array }>;

/**
 * The items of an encapsulated Pixel Data value, up to its delimiter or the
 * end, and why reading stopped before then when an item could not be read.
 */
function readItems(value: Uint8Array): Readonly<{
  items: Item[];
  unread?: string;
}> {
  const view = dataViewOf(value);
  const items: Item[] = [];
  const stopped = (unread: string) => ({ items, unread });
  let position = 0;
  while (position < value.length) {
    if (position + ITEM_HEAD_LENGTH > value.length)
      return stopped(`an item head at byte ${position} is cut short`);
    const group = view.getUint16(position, true);
    const element = view.getUint16(position + 2, true);
    const length = view.getUint32(position + 4, true);
    if (isTag(SEQUENCE_DELIMITER_TAG, group, element)) return { items };
    if (!isTag(ITEM_TAG, group, element))
      return stopped(
        `expected an item at byte ${position}, found tag (${group.toString(16)},${element.toString(16)})`
      );
    if (length === UNDEFINED_LENGTH)
      return stopped(`the item at byte ${position} has an undefined length`);
    const start = position + ITEM_HEAD_LENGTH;
    if (start + length > value.length)
      return stopped(
        `the item at byte ${position} needs ${length} bytes; ${value.length - start} remain`
      );
    items.push({ position, bytes: value.subarray(start, start + length) });
    position = start + length;
  }
  // A value that ends exactly after its last item is read as if delimited.
  return { items };
}

/** A Basic Offset Table's entries, or undefined when its length is not whole entries. */
function readOffsetTable(table: Uint8Array) {
  if (table.length % 4 !== 0) return undefined;
  const view = dataViewOf(table);
  return Array.from({ length: table.length / 4 }, (_, index) =>
    view.getUint32(index * 4, true)
  );
}

const joinFragments = (fragments: readonly Fragment[]) =>
  fragments.length === 1
    ? fragments[0].bytes
    : concatBytes(fragments.map(({ bytes }) => bytes));

/**
 * The frames a Basic Offset Table marks, or undefined when it does not hold
 * `frameCount` entries that each start a fragment, in order, from the first.
 */
function framesFromTable(
  fragments: readonly Fragment[],
  table: Uint8Array,
  frameCount: number
) {
  const offsets = readOffsetTable(table);
  if (offsets?.length !== frameCount) return undefined;
  const indexAt = new Map(
    fragments.map((fragment, index) => [fragment.offset, index])
  );
  const starts = offsets.flatMap((offset) => indexAt.get(offset) ?? []);
  const fits =
    starts.length === offsets.length &&
    starts[0] === 0 &&
    starts.every((start, frame) => frame === 0 || start > starts[frame - 1]);
  return fits
    ? starts.map((start, frame) =>
        fragments.slice(start, starts[frame + 1] ?? fragments.length)
      )
    : undefined;
}

/**
 * Whether a fragment ends a JPEG image: an End Of Image marker in its last
 * ten bytes, where pydicom looks, followed by nothing but the one pad byte an
 * even item length needs or by zero bytes.
 */
function endsJpegImage({ bytes }: Fragment) {
  for (let at = bytes.length - 2; at >= bytes.length - 10 && at >= 0; at -= 1)
    if (bytes[at] === 0xff && bytes[at + 1] === 0xd9) {
      const after = bytes.subarray(at + 2);
      return after.length <= 1 || after.every((byte) => byte === 0);
    }
  return false;
}

const framesAtJpegEnds = (fragments: readonly Fragment[]) =>
  fragments.reduce<Fragment[][]>((grouped, fragment, index) => {
    if (index === 0 || endsJpegImage(fragments[index - 1]))
      grouped.push([fragment]);
    else grouped[grouped.length - 1].push(fragment);
    return grouped;
  }, []);

/** The source bytes of an encapsulated Pixel Data value. */
export const encapsulatedRange = ({
  valueOffset: start,
  length,
}: Pick<PixelDataElement, 'valueOffset' | 'length'>) =>
  // Some writers give the fragment sequence a length instead of a delimiter.
  length === undefined ? { start } : { start, end: start + length };

const eachAFrame = (fragments: readonly Fragment[]) =>
  fragments.map((fragment) => [fragment]);

/**
 * The fragments of each frame `fragments` hold, by the first rule that
 * applies: one fragment each when there are `frameCount` of them and none
 * was lost, every fragment for a single frame, the Basic Offset Table when
 * it marks each frame, the fragments that end in a JPEG End Of Image marker,
 * and else one fragment each. The End Of Image rule reads JPEG, JPEG-LS and
 * JPEG 2000 codestreams, which all end in the same marker; RLE has none.
 * When some items went unread (`whole` is false), a last frame that may
 * continue in them, by that rule, is left out.
 */
function framesOf(
  fragments: readonly Fragment[],
  table: Uint8Array,
  frameCount: number,
  whole: boolean
): Fragment[][] {
  if (whole && fragments.length === frameCount) return eachAFrame(fragments);
  if (frameCount === 1) return whole ? [[...fragments]] : [];
  const marked = framesFromTable(fragments, table, frameCount);
  if (marked) return whole ? marked : marked.slice(0, -1);
  if (fragments.some(endsJpegImage)) {
    const frames = framesAtJpegEnds(fragments);
    const open = !endsJpegImage(fragments[fragments.length - 1]);
    return whole || !open ? frames : frames.slice(0, -1);
  }
  return eachAFrame(fragments);
}

/**
 * Cuts an encapsulated Pixel Data value (the bytes after its element head)
 * into the first `frameCount` frames it holds, as `framesOf` finds them. A
 * value that holds fewer, or whose items cannot all be read, gives the frames
 * found in the items read, but not a last frame that may continue in an
 * unreadable item, and says why the rest are missing, as pydicom yields what
 * it finds. A frame of one fragment is a view into `value`; a
 * frame of several is a copy.
 */
export function splitEncapsulatedFrames(
  value: Uint8Array,
  frameCount: number
): Readonly<{ frames: Uint8Array[]; missing?: Error }> {
  const { items, unread } = readItems(value);
  const [table, ...rest] = items;
  const fragments = rest.map(({ position, bytes }) => ({
    offset: position - rest[0].position,
    bytes,
  }));
  const found =
    fragments.length === 0
      ? []
      : framesOf(fragments, table.bytes, frameCount, unread === undefined);
  const frames = found.slice(0, frameCount).map(joinFragments);
  if (frames.length === frameCount) return { frames };
  const empty = table ? 'no fragments' : 'no Basic Offset Table item';
  const reason = unread ?? (fragments.length === 0 ? empty : undefined);
  const counted = `${frames.length} of ${frameCount} frames`;
  return {
    frames,
    missing: new Error(
      reason
        ? `Malformed encapsulated Pixel Data after ${counted}: ${reason}`
        : `Encapsulated Pixel Data holds ${counted}`
    ),
  };
}
