import { describe, it, expect } from 'vitest';
import { retypeFile } from '@/src/io/io';
import updateUriType from '@/src/io/import/processors/updateUriType';
import { uriToDataSource } from '@/src/io/import/dataSource';
import { stripFileMeta } from '@/tests/specs/syntheticDicom';
import { syntheticSlice } from '@/tests/dicomSourceFixtures';
import { bytesFetcher } from '@/tests/fetcherFixtures';

function makeEmptyFile(name: string) {
  return new File([], name);
}

function makeDicomFile(name: string) {
  const buffer = new Uint8Array(132);
  buffer[128] = 'D'.charCodeAt(0);
  buffer[129] = 'I'.charCodeAt(0);
  buffer[130] = 'C'.charCodeAt(0);
  buffer[131] = 'M'.charCodeAt(0);
  return new File([buffer.buffer], name);
}

// SOP Class UID in explicit VR, as a data set with no preamble opens.
function makeBareDicomFile(name: string) {
  return new File(
    [new Uint8Array([0x08, 0x00, 0x16, 0x00, 0x55, 0x49, 0x02, 0x00, 0x31, 0])],
    name
  );
}

describe('I/O', () => {
  it('should detect dicom files', async () => {
    expect((await retypeFile(makeDicomFile('file.DCM'))).type).to.equal(
      'application/dicom'
    );
    expect((await retypeFile(makeDicomFile('somedicom'))).type).to.equal(
      'application/dicom'
    );
  });

  it('should detect an extensionless dicom data set that has no preamble', async () => {
    expect((await retypeFile(makeBareDicomFile('IM000001'))).type).to.equal(
      'application/dicom'
    );
  });

  it('should detect a streamed extensionless dicom data set that has no preamble', async () => {
    const source = {
      ...uriToDataSource('https://example.com/instances/1', 'IM000001'),
      // A content type that names no format, so the type comes from the bytes.
      fetcher: bytesFetcher(
        stripFileMeta(syntheticSlice()),
        'application/octet-stream'
      ),
    };
    expect(await updateUriType(source)).toMatchObject({
      type: 'intermediate',
      dataSources: [{ mime: 'application/dicom' }],
    });
  });

  it('should leave an extensionless file of another format untyped', async () => {
    const elf = new File(
      [new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0])],
      'tool'
    );
    expect((await retypeFile(elf)).type).to.equal('');
  });

  it('should retype files based on extension', async () => {
    expect((await retypeFile(makeEmptyFile('test.VTI'))).type).to.equal(
      'application/vnd.unknown.vti'
    );
  });
});
