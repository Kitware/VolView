import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { extractFilesFromZip } from '../zip';

const MEMBER = 'a.dcm';
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const CENTRAL_HEADER_SIGNATURE = 0x02014b50;
// Offsets of the uncompressed size in each header (APPNOTE 4.3.7, 4.3.12).
const LOCAL_UNCOMPRESSED_SIZE = 22;
const CENTRAL_UNCOMPRESSED_SIZE = 24;

/** A one member archive whose headers record `recorded` as the member's size. */
async function archiveRecording(content: Uint8Array, recorded: number) {
  const zip = new JSZip();
  zip.file(MEMBER, content);
  const bytes = await zip.generateAsync({
    type: 'arraybuffer',
    compression: 'DEFLATE',
  });
  const view = new DataView(bytes);
  for (let at = 0; at + 4 <= bytes.byteLength; at += 1) {
    const signature = view.getUint32(at, true);
    if (signature === LOCAL_HEADER_SIGNATURE)
      view.setUint32(at + LOCAL_UNCOMPRESSED_SIZE, recorded, true);
    if (signature === CENTRAL_HEADER_SIGNATURE)
      view.setUint32(at + CENTRAL_UNCOMPRESSED_SIZE, recorded, true);
  }
  return new File([bytes], 'archive.zip');
}

describe('extractFilesFromZip', () => {
  it('extracts a member', async () => {
    const content = Uint8Array.from({ length: 64 }, (_, i) => i);

    const [entry] = await extractFilesFromZip(
      await archiveRecording(content, content.length)
    );

    expect(entry.archivePath).toBe(`/${MEMBER}`);
    expect(new Uint8Array(await entry.file.arrayBuffer())).toEqual(content);
  });

  it('calls an archive corrupt when a member inflates past the size it records', async () => {
    const archive = await archiveRecording(new Uint8Array(4096), 16);

    await expect(extractFilesFromZip(archive)).rejects.toThrow(
      'The archive is corrupt: a member does not inflate to the size the archive records'
    );
  });
});
