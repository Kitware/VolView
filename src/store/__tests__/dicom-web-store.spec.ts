import { useDicomMetaStore } from '@/src/store/dicom-web/dicom-meta-store';
import { useViewStore } from '@/src/store/views';
import {
  asErrorResult,
  asLoadableResult,
  asOkayResult,
} from '@/src/io/import/common';
import {
  MessageType,
  useMessageStore,
  type ErrorOptions,
} from '@/src/store/messages';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

import {
  type PatientInfo,
  type StudyInfo,
  type VolumeInfo,
  useDICOMStore,
} from '@/src/store/datasets-dicom';
import {
  isDownloadable,
  useDicomWebStore,
} from '@/src/store/dicom-web/dicom-web-store';
import { readDicomDataset } from '@/src/dicom/core/metadata/readDataset';
import { instanceFor } from '@/tests/dicomDataset';
import { buildSlice } from '@/tests/specs/dicomElementFixtures';
import { structuredReport } from '@/tests/specs/syntheticDicom';
import type { DataSource } from '@/src/io/import/dataSource';
import { imageFactory, onlyId } from './dicomImportFixtures';

const patient: PatientInfo = {
  PatientID: 'patient-1',
  PatientName: 'Test Patient',
  PatientBirthDate: '',
  PatientSex: '',
};

const study: StudyInfo = {
  StudyID: 'study-1',
  StudyInstanceUID: 'study-uid',
  StudyDate: '',
  StudyTime: '',
  AccessionNumber: '',
  StudyDescription: '',
};

function volume(VolumeID: string, SeriesInstanceUID: string): VolumeInfo {
  return {
    NumberOfSlices: 1,
    VolumeID,
    Modality: 'CT',
    SeriesInstanceUID,
    SeriesNumber: '1',
    SeriesDescription: '',
    WindowLevel: '',
    WindowWidth: '',
    kind: 'volume',
  };
}

describe('DICOMweb loaded-series tracking', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('does not treat a different series with a shared UID prefix as loaded', () => {
    const dicomStore = useDICOMStore();
    const dicomWebStore = useDicomWebStore();

    dicomStore._updateDatabase(
      patient,
      study,
      volume('1.2.3.orientation', '1.2.3')
    );
    dicomStore._updateDatabase(
      patient,
      study,
      volume('1.2.30.orientation', '1.2.30')
    );
    dicomWebStore.volumes['1.2.3'] = {
      state: 'Done',
      loaded: 1,
      total: 1,
    };

    dicomStore.deleteVolume('1.2.3.orientation');

    expect(dicomWebStore.volumes['1.2.3']).toEqual({
      state: 'Remote',
      loaded: 0,
      total: 1,
    });
  });

  // The writer pads the odd length UID with a NUL; the second file pads it
  // with a space.
  it('allows downloading a series again once its volume, read from padded UIDs, is deleted', () => {
    const store = useDICOMStore();
    const remote = useDicomWebStore();
    const slices = ['1.2.3', '1.2.3 '].map((seriesUid, index) =>
      instanceFor(
        readDicomDataset(
          buildSlice({
            seriesUid,
            sopUid: `1.2.3.${index + 1}`,
            instanceNumber: index + 1,
            imagePositionPatient: [0, 0, index],
          })
        )
      )
    );
    const id = onlyId(
      store.importInstances(slices, {
        createImage: imageFactory().createImage,
      })
    );
    remote.volumes['1.2.3'] = { state: 'Done', loaded: 2, total: 2 };
    store.deleteVolume(id);
    expect(isDownloadable(remote.volumes['1.2.3'])).toBe(true);
  });
});

/** A remote series listed by the DICOMweb browser, and a spy on view selection. */
function remoteSeries() {
  useDicomMetaStore().importMeta({
    ...patient,
    ...study,
    ...volume('remote', 'series-uid'),
    SopInstanceUID: 'instance',
    StudyName: '',
    InstanceNumber: '1',
    Rows: '4',
    Columns: '4',
  });
  const select = vi.spyOn(useViewStore(), 'setDataForAllViews');
  return { select, store: useDicomWebStore() };
}

describe('unsupported DICOMweb downloads', () => {
  beforeEach(() => setActivePinia(createPinia()));
  it('keeps existing views and a retryable card when every result was skipped', async () => {
    const { select, store } = remoteSeries();
    const retrieve = vi.fn(async () => [new File([], 'rt.dcm')]);
    const importSources = async (sources: DataSource[]) =>
      sources.map(asOkayResult);
    await store.downloadVolume('series-uid', retrieve, importSources);
    expect(store.volumes['series-uid'].state).toBe('Error');
    expect(select).not.toHaveBeenCalled();
    await store.downloadVolume('series-uid', retrieve, importSources);
    expect(retrieve).toHaveBeenCalledTimes(2);
  });

  it('leaves the skip warning as the only notice when every result was skipped', async () => {
    const { store } = remoteSeries();
    const errors: string[] = [];
    await store.downloadVolume(
      'series-uid',
      async () => [new File([], 'sr.dcm')],
      async (sources: DataSource[]) => sources.map(asOkayResult),
      (title) => errors.push(title)
    );
    expect(errors).toEqual([]);
  });

  it('warns about every skipped series, not only the first', async () => {
    const { store } = remoteSeries();
    const report = structuredReport();
    const retrieve = async () => [
      new File([report as BlobPart], 'sr.dcm', { type: 'application/dicom' }),
    ];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const warnings = () =>
      useMessageStore().messages.filter(
        ({ type }) => type === MessageType.Warning
      );

    await store.downloadVolume('series-uid', retrieve);
    expect(store.volumes['series-uid'].state).toBe('Error');
    await store.downloadVolume('series-uid', retrieve);

    expect(warnings()).toHaveLength(2);
  });
});

describe('partly failed DICOMweb downloads', () => {
  beforeEach(() => setActivePinia(createPinia()));
  it('shows the loaded volume and names every failed file in one notice', async () => {
    const { select, store } = remoteSeries();
    const retrieve = async () => [
      new File([], 'good.dcm'),
      new File([], 'bad.dcm'),
      new File([], 'worse.dcm'),
    ];
    const importSources = async ([good, bad, worse]: DataSource[]) => [
      asLoadableResult('volume-1', good, 'image'),
      asErrorResult(new Error('bad.dcm is not DICOM'), bad),
      asErrorResult(new Error('worse.dcm is not DICOM'), worse),
    ];

    const errors: Array<[string, ErrorOptions]> = [];
    await store.downloadVolume(
      'series-uid',
      retrieve,
      importSources,
      (title, options) => errors.push([title, options])
    );

    expect(store.volumes['series-uid'].state).toBe('Done');
    expect(select).toHaveBeenCalledWith('volume-1');
    expect(errors).toEqual([
      [
        expect.stringMatching(/^2 of .* may be incomplete/),
        expect.objectContaining({
          details: 'bad.dcm is not DICOM\nworse.dcm is not DICOM',
        }),
      ],
    ]);
  });

  it('counts every file of a failed collection', async () => {
    const { store } = remoteSeries();
    const retrieve = async () =>
      ['good.dcm', 'a.dcm', 'b.dcm', 'c.dcm'].map((name) => new File([], name));
    const importSources = async ([good, ...failed]: DataSource[]) => [
      asLoadableResult('volume-1', good, 'image'),
      asErrorResult(new Error('No instance declares Bits Stored'), {
        type: 'collection',
        sources: failed,
      }),
    ];

    const titles: string[] = [];
    await store.downloadVolume('series-uid', retrieve, importSources, (title) =>
      titles.push(title)
    );

    expect(titles).toEqual([expect.stringMatching(/^3 of /)]);
  });
});

describe('split DICOMweb downloads', () => {
  beforeEach(() => setActivePinia(createPinia()));
  it('shows the volume with the most slices', async () => {
    const { select, store } = remoteSeries();
    const retrieve = async () =>
      ['localizer.dcm', 'main.dcm'].map((name) => new File([], name));
    const importSources = async ([localizer, main]: DataSource[]) => {
      const dicomStore = useDICOMStore();
      dicomStore._updateDatabase(patient, study, {
        ...volume('localizer', 'series-uid'),
        NumberOfSlices: 3,
      });
      dicomStore._updateDatabase(patient, study, {
        ...volume('main', 'series-uid'),
        NumberOfSlices: 200,
      });
      return [
        asLoadableResult('localizer', localizer, 'image'),
        asLoadableResult('main', main, 'image'),
      ];
    };

    await store.downloadVolume('series-uid', retrieve, importSources);

    expect(select).toHaveBeenCalledWith('main');
  });
});
