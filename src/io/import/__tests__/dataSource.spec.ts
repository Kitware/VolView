import { describe, it, expect } from 'vitest';
import {
  getDataSourceName,
  isRemoteDataSource,
  sourceIdentity,
  type DataSource,
} from '@/src/io/import/dataSource';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { datasetFromTags, instanceFor } from '@/tests/dicomDataset';

describe('isRemoteDatasource', () => {
  it('should work', () => {
    expect(isRemoteDataSource(undefined)).to.be.false;

    expect(
      isRemoteDataSource({
        type: 'file',
        file: new File([], 'name'),
        fileType: 'type',
      })
    ).to.be.false;

    expect(
      isRemoteDataSource({
        type: 'file',
        file: new File([], 'name'),
        fileType: 'type',
        parent: {
          type: 'uri',
          uri: 'http://',
          name: 'name',
        },
      })
    ).to.be.true;
  });
});

describe('getDataSourceName', () => {
  it('should work', () => {
    expect(
      getDataSourceName({
        type: 'file',
        file: new File([], 'name'),
        fileType: 'ft',
      })
    ).to.equal('name');

    expect(
      getDataSourceName({
        type: 'uri',
        uri: 'http://',
        name: 'name',
      })
    ).to.equal('name');

    expect(
      getDataSourceName({
        type: 'collection',
        sources: [
          {
            type: 'file',
            file: new File([], 'name'),
            fileType: 'ft',
          },
        ],
      })
    ).to.equal('name');

    expect(
      getDataSourceName({
        type: 'dicom',
        instance: {} as Instance,
      })
    ).to.equal(null);

    expect(
      getDataSourceName({
        type: 'dicom',
        instance: {} as Instance,
        parent: {
          type: 'file',
          file: new File([], 'name'),
          fileType: 'ft',
        },
      })
    ).to.equal('name');
  });
});

describe('sourceIdentity', () => {
  const file = new File(['bytes'], 'slice.dcm', {
    type: 'application/dicom',
    lastModified: 7,
  });
  const fileSource: DataSource = { type: 'file', file, fileType: file.type };
  const uri: DataSource = {
    type: 'uri',
    uri: 'https://example.test/slice.dcm',
    name: 'slice.dcm',
  };
  const dicom = (sop: string, parent: DataSource): DataSource => ({
    type: 'dicom',
    instance: instanceFor(datasetFromTags([[Tags.SOPInstanceUID, sop]])),
    parent,
  });

  it('knows a file by its name, size and modification time', () => {
    expect(sourceIdentity(fileSource)).toBe('file::slice.dcm:5:7');
  });

  it('knows a downloaded file by its URI', () => {
    expect(sourceIdentity({ ...fileSource, parent: uri })).toBe(
      'uri:https://example.test/slice.dcm'
    );
  });

  it('knows an archive member by its archive and path', () => {
    expect(
      sourceIdentity({
        ...fileSource,
        parent: { type: 'archive', path: 'a/slice.dcm', parent: uri },
      })
    ).toBe('archive:uri:https://example.test/slice.dcm:a/slice.dcm');
  });

  it('knows a DICOM instance by its identity, else by where it was read', () => {
    expect(sourceIdentity(dicom('1.2.3', uri))).toBe('dicom:uid:1.2.3');
    expect(sourceIdentity(dicom('', uri))).toBe(
      'uri:https://example.test/slice.dcm'
    );
  });

  it('knows a DICOM instance without a SOP Instance UID by its key', () => {
    const source = dicom('', uri);
    if (source.type !== 'dicom') throw new Error('expected a DICOM source');

    expect(
      sourceIdentity({
        ...source,
        instance: { ...source.instance, key: 'uri:https://example.test/a' },
      })
    ).toBe('dicom:key:uri:https://example.test/a');
  });
});
