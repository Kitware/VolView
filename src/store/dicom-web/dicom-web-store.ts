import { computed, ref, watch } from 'vue';
import { useLocalStorage, UrlParams } from '@vueuse/core';
import { defineStore } from 'pinia';
import vtkURLExtract from '@kitware/vtk.js/Common/Core/URLExtract';

import { omit, remapKeys } from '@/src/utils';
import { fileToDataSource } from '@/src/io/import/dataSource';
import {
  convertSuccessResultToDataSelection,
  importDataSources,
} from '@/src/io/import/importDataSources';
import { useDICOMStore } from '@/src/store/datasets-dicom';
import { useMessageStore, type ErrorOptions } from '@/src/store/messages';
import { useDicomMetaStore } from '@/src/store/dicom-web/dicom-meta-store';
import {
  searchForStudies,
  fetchSeries,
  fetchInstanceThumbnail,
  retrieveStudyMetadata,
  retrieveSeriesMetadata,
  parseUrl,
  Instance,
} from '@/src/core/dicom-web-api';
import { useViewStore } from '@/src/store/views';
import {
  isVolumeResult,
  type ImportDataSourcesResult,
} from '@/src/io/import/common';
import { trimDicomPadding } from '@/src/dicom/core/utils';

const DICOM_WEB_URL_PARAM = 'dicomweb';

export type ProgressState = 'Remote' | 'Pending' | 'Error' | 'Done';

export interface VolumeProgress {
  state: ProgressState;
  loaded: number;
  total: number;
}

interface Progress {
  [name: string]: VolumeProgress;
}

export const isDownloadable = (progress?: VolumeProgress) =>
  !progress || ['Pending', 'Done'].every((state) => state !== progress.state);

const fetchFunctions = {
  host: searchForStudies,
  studies: retrieveStudyMetadata,
  series: retrieveSeriesMetadata,
};

const levelToFetchKey = {
  studies: 'studyInstanceUID',
  series: 'seriesInstanceUID',
};

const levelToMetaKey = {
  studies: 'StudyInstanceUID',
  series: 'SeriesInstanceUID',
};

type InitialDicomListFetchProgress = 'Idle' | 'Pending' | 'Done';

// One failed request should not hide what the other requests returned.
const importSettled = (results: PromiseSettledResult<Instance[]>[]) => {
  const dicoms = useDicomMetaStore();
  results.forEach((result) => {
    if (result.status === 'fulfilled')
      result.value.forEach((instance) => dicoms.importMeta(instance));
  });
  const failure = results.find((result) => result.status === 'rejected');
  if (failure)
    useMessageStore().addError('Failed to fetch DICOMWeb metadata', {
      error: failure.reason,
    });
};

const addError = (title: string, options: ErrorOptions) => {
  useMessageStore().addError(title, options);
};

/**
 * The volume to show from a series download, or undefined when every file was
 * skipped. Files that failed beside a loaded volume are reported without
 * hiding it.
 */
function primaryVolumeResult(
  results: ImportDataSourcesResult[],
  reportError: typeof addError
) {
  const failures = results.filter((result) => result.type === 'error');
  const selectable = results.filter(isVolumeResult);
  if (selectable.length === 0) {
    // The import tells the user once per session why such files are skipped.
    if (results.every((result) => result.type === 'ok')) return undefined;
    throw (
      failures[0]?.error ??
      new Error('The series contains no supported image data')
    );
  }
  // One notice for the series, however many of its files failed.
  const failedFiles = failures.reduce(
    (count, { dataSource }) =>
      count +
      (dataSource.type === 'collection' ? dataSource.sources.length : 1),
    0
  );
  if (failures.length > 0)
    reportError(
      `${failedFiles} of the DICOM series' files failed to load; the volume may be incomplete`,
      {
        error: failures[0].error,
        details: failures.map(({ error }) => error.message).join('\n'),
      }
    );
  // A series holding overlapping acquisitions loads as several volumes;
  // show the one with the most slices rather than whichever import
  // happened to finish first.
  const dicomStore = useDICOMStore();
  const sliceCount = (result: (typeof selectable)[number]) =>
    dicomStore.volumeInfo[result.dataID]?.NumberOfSlices ?? 0;
  return selectable.reduce((best, result) =>
    sliceCount(result) > sliceCount(best) ? result : best
  );
}

/**
 * Collect DICOM data from DICOMWeb
 */
export const useDicomWebStore = defineStore('dicom-web', () => {
  const { VITE_DICOM_WEB_NAME, VITE_DICOM_WEB_URL } = import.meta.env;
  // GUI display name
  const hostName = VITE_DICOM_WEB_NAME
    ? ref(VITE_DICOM_WEB_NAME)
    : useLocalStorage<string>('dicomWebHostName', '');

  // URL param overrides env var, which overrides local storage
  const urlParams = vtkURLExtract.extractURLParameters() as UrlParams;
  const dicomWebFromURLParam = urlParams[DICOM_WEB_URL_PARAM] as
    | string
    | undefined;
  const hostConfig = dicomWebFromURLParam ?? VITE_DICOM_WEB_URL;

  // Don't save URL param or env var to local storage. Only save user input.
  const savedHost = useLocalStorage<string | null>('dicomWebHost', ''); // null if cleared by vuetify text input

  const host = ref<string | null>(hostConfig ?? savedHost.value);

  watch(savedHost, () => {
    host.value = savedHost.value;
  });

  // Remove trailing slash and pull study/series IDs from URL
  const parsedURL = computed(() => parseUrl(host.value ?? ''));

  const cleanHost = computed(() => parsedURL.value.host);
  const isConfigured = computed(() => !!cleanHost.value);

  const fetchVolumeThumbnail = async (volumeKey: string) => {
    const dicoms = useDicomMetaStore();
    const volumeInfo = dicoms.volumeInfo[volumeKey];
    const middleSlice = Math.floor(volumeInfo.NumberOfSlices / 2);
    const middleInstance = dicoms.volumeInstances[volumeKey]
      .map((instanceKey) => dicoms.instanceInfo[instanceKey])
      .sort(
        ({ InstanceNumber: a }, { InstanceNumber: b }) => Number(a) - Number(b)
      )[middleSlice];

    const studyKey = dicoms.volumeStudy[volumeKey];
    const studyInfo = dicoms.studyInfo.get(studyKey)!;
    const instance = {
      studyInstanceUID: studyInfo.StudyInstanceUID,
      seriesInstanceUID: volumeInfo.SeriesInstanceUID,
      sopInstanceUID: middleInstance.SopInstanceUID,
    };
    return fetchInstanceThumbnail(cleanHost.value, instance);
  };

  const fetchPatientMeta = async (patientKey: string) => {
    const dicoms = useDicomMetaStore();
    const series = await Promise.allSettled(
      dicoms.patientStudies
        .get(patientKey)!
        .map((studyKey) => dicoms.studyInfo.get(studyKey)!)
        .map(async (studyMeta) => {
          const seriesMetas = await retrieveStudyMetadata(cleanHost.value, {
            studyInstanceUID: studyMeta.StudyInstanceUID,
          });
          return seriesMetas.map((seriesMeta) => ({
            ...studyMeta,
            ...seriesMeta,
          }));
        })
    );
    importSettled(series);
  };

  const fetchVolumesMeta = async (volumeKeys: string[]) => {
    const dicoms = useDicomMetaStore();
    const series = await Promise.allSettled(
      volumeKeys.map(async (volumeKey) => {
        const volumeMeta = dicoms.volumeInfo[volumeKey];
        const studyMeta = dicoms.studyInfo.get(dicoms.volumeStudy[volumeKey])!;
        const instanceMetas = await retrieveSeriesMetadata(cleanHost.value, {
          studyInstanceUID: studyMeta.StudyInstanceUID,
          seriesInstanceUID: volumeMeta.SeriesInstanceUID,
        });
        return instanceMetas.map((instanceMeta) => ({
          ...studyMeta,
          ...volumeMeta,
          ...instanceMeta,
        }));
      })
    );
    importSettled(series);
  };

  const volumes = ref({} as Progress);

  const downloadVolume = async (
    volumeKey: string,
    retrieve = fetchSeries,
    importSources = importDataSources,
    reportError = addError
  ) => {
    const dicoms = useDicomMetaStore();

    if (!isDownloadable(volumes.value[volumeKey])) return;

    volumes.value[volumeKey] = {
      ...volumes.value[volumeKey],
      state: 'Pending',
      loaded: 0,
      total: 0,
    };

    const progressCallback = ({ loaded, total }: ProgressEvent) => {
      volumes.value[volumeKey] = {
        ...volumes.value[volumeKey],
        loaded,
        total,
      };
    };

    const failed = () => {
      volumes.value[volumeKey] = {
        ...volumes.value[volumeKey],
        state: 'Error',
        loaded: 0,
      };
    };

    try {
      const volumeInfo = dicoms.volumeInfo[volumeKey];
      if (!volumeInfo) {
        throw new Error('DICOMWeb metadata is unavailable for this series');
      }
      const studyInfo = dicoms.studyInfo.get(dicoms.volumeStudy[volumeKey])!;
      const seriesInfo = {
        studyInstanceUID: studyInfo.StudyInstanceUID,
        seriesInstanceUID: volumeInfo.SeriesInstanceUID,
      };
      const files = await retrieve(
        cleanHost.value,
        seriesInfo,
        progressCallback
      );

      if (!files) {
        throw new Error('Could not fetch series');
      }

      const results = await importSources(files.map(fileToDataSource));
      if (results.length === 0) {
        throw new Error('Did not receive a load result');
      }
      const primaryResult = primaryVolumeResult(results, reportError);
      if (!primaryResult) {
        failed();
        return;
      }
      const selection = convertSuccessResultToDataSelection(primaryResult);
      useViewStore().setDataForAllViews(selection);
      volumes.value[volumeKey] = {
        ...volumes.value[volumeKey],
        state: 'Done',
      };
    } catch (error) {
      reportError('Failed to load DICOM', { error: error as Error });
      failed();
    }
  };

  const fetchDicomsProgress = ref<InitialDicomListFetchProgress>('Idle');
  const fetchError = ref<undefined | unknown>(undefined);
  // DICOMWeb DataBrowser components automatically expands panels if true
  const linkedToStudyOrSeries = ref(false);
  const fetchDicoms = async () => {
    fetchDicomsProgress.value = 'Pending';
    fetchError.value = undefined;
    linkedToStudyOrSeries.value = false;

    const dicoms = useDicomMetaStore();
    dicoms.$reset();
    if (!cleanHost.value) return;

    const deepestLevel = Object.keys(
      parsedURL.value
    ).pop() as keyof typeof fetchFunctions; // at least host key guaranteed to exist

    linkedToStudyOrSeries.value =
      deepestLevel === 'studies' || deepestLevel === 'series';

    const fetchFunc = fetchFunctions[deepestLevel];
    const urlIDs = omit(parsedURL.value, 'host');
    const fetchOptions = remapKeys(urlIDs, levelToFetchKey);
    try {
      const fetchedMetas = await fetchFunc(
        cleanHost.value,
        fetchOptions as any
      );

      const urlMetaIDs = remapKeys(urlIDs, levelToMetaKey);

      const fullMeta = fetchedMetas.map((fetchedMeta) => ({
        ...urlMetaIDs,
        ...fetchedMeta,
      }));
      fullMeta.forEach((instance) => dicoms.importMeta(instance));

      // downloadVolume reports its own failures, so the list need not wait.
      if (deepestLevel === 'series' && fullMeta.length > 0) {
        downloadVolume(Object.values(parsedURL.value).pop() as string);
      }
    } catch (error) {
      fetchError.value = error;
      console.error(error);
    }

    fetchDicomsProgress.value = 'Done';
  };

  const message = computed(() => {
    if (fetchError.value)
      return `Error fetching DICOMWeb data: ${fetchError.value}`;

    const dicoms = useDicomMetaStore();
    if (fetchDicomsProgress.value === 'Done' && dicoms.patientInfo.size === 0)
      return 'Found zero dicoms.';

    return '';
  });

  // Safe to call in components' setup()
  let lastFetchedHostUrl: string | null = '';
  const fetchDicomsOnce = () => {
    if (lastFetchedHostUrl !== host.value || message.value) {
      lastFetchedHostUrl = host.value;
      fetchDicoms();
    }
  };

  const loadedDicoms = useDICOMStore();
  loadedDicoms.$onAction(({ name, args, after }) => {
    if (name !== 'deleteVolume') return;

    const [loadedVolumeKey] = args;
    const seriesInstanceUID = trimDicomPadding(
      loadedDicoms.volumeInfo[loadedVolumeKey]?.SeriesInstanceUID ?? ''
    );

    // Downloading a split series again restores a deleted volume beside its siblings.
    after(() => {
      if (!seriesInstanceUID || !(seriesInstanceUID in volumes.value)) return;
      volumes.value[seriesInstanceUID] = {
        ...volumes.value[seriesInstanceUID],
        state: 'Remote',
        loaded: 0,
      };
    });
  });

  return {
    host,
    savedHost,
    isConfigured,
    hostName,
    message,
    volumes,
    linkedToStudyOrSeries,
    fetchDicomsOnce,
    fetchPatientMeta,
    fetchVolumesMeta,
    fetchVolumeThumbnail,
    downloadVolume,
  };
});
