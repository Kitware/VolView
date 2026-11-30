import {
  ImportHandler,
  type ImportContext,
  ImportResult,
  asErrorResult,
  asLoadableResult,
  asOkayResult,
  ConfigResult,
  LoadableVolumeResult,
  LoadableResult,
  ErrorResult,
  ImportDataSourcesResult,
  asIntermediateResult,
  StateFileSetupResult,
  isVolumeResult,
} from '@/src/io/import/common';
import {
  DataSource,
  DicomInstanceSource,
  findStateFileLeaves,
  getDataSourceName,
} from '@/src/io/import/dataSource';
import handleDicom from '@/src/io/import/processors/handleDicom';
import extractArchive from '@/src/io/import/processors/extractArchive';
import handleAmazonS3 from '@/src/io/import/processors/handleAmazonS3';
import handleGoogleCloudStorage from '@/src/io/import/processors/handleGoogleCloudStorage';
import importSingleFile from '@/src/io/import/processors/importSingleFile';
import handleRemoteManifest from '@/src/io/import/processors/remoteManifest';
import {
  restoreStateFile,
  completeStateFileRestore,
  type RestoreOptions,
} from '@/src/io/import/processors/restoreStateFile';
import updateFileMimeType from '@/src/io/import/processors/updateFileMimeType';
import handleConfig from '@/src/io/import/processors/handleConfig';
import {
  applyPreStateConfig,
  applyPostStateConfig,
} from '@/src/io/import/configJson';
import updateUriType from '@/src/io/import/processors/updateUriType';
import openUriStream from '@/src/io/import/processors/openUriStream';
import downloadStream from '@/src/io/import/processors/downloadStream';
import { settledQueue } from '@/src/utils/settledQueue';
import { evaluateChain, Skip } from '@/src/utils/evaluateChain';
import { ensureError } from '@/src/utils';
import { groupBy } from '@/src/dicom/core/collections/groupBy';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import { useDatasetStore } from '@/src/store/datasets';
import {
  useDICOMStore,
  type ImportInstancesDeps,
} from '@/src/store/datasets-dicom';
import { useMessageStore } from '@/src/store/messages';
import { shouldSkipImportSource } from '@/src/io/import/shouldSkipImportSource';

const unhandledResource: ImportHandler = (dataSource) => {
  return asErrorResult(new Error('Failed to handle resource'), dataSource);
};

const handleCollections: ImportHandler = (dataSource) => {
  if (dataSource.type !== 'collection') return Skip;
  // Propagate stateFileLeaf to sources so DICOM volumes can be mapped back to state file datasets
  const sources = dataSource.stateFileLeaf
    ? dataSource.sources.map((src) => ({
        ...src,
        stateFileLeaf: dataSource.stateFileLeaf,
      }))
    : dataSource.sources;
  return asIntermediateResult(sources);
};

const applyConfigsPostState = (
  results: Array<ConfigResult>
): (ConfigResult | ErrorResult)[] =>
  results.map((result) => {
    try {
      applyPostStateConfig(result.config);
      return result;
    } catch (err) {
      return asErrorResult(ensureError(err), result.dataSource);
    }
  });

const compareSourceOrder = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
};

// The restore-time stateID -> storeID map: every state-file leaf a loadable
// covers maps to its ONE store id. Many-to-one is the normal shape: a merged
// multi-file DICOM volume covers every member file's per-file dataset id. A
// dataset whose leaves now load as SEVERAL volumes (a series since split into
// acquisitions) has a different grid than its saved state; it is left
// unmapped so restore reports it instead of binding annotations, layers, and
// views to the wrong slices, as is a saved volume `enclosed` by a larger one.
export function buildStateIDToStoreID(
  loadables: readonly LoadableResult[],
  enclosed: Record<string, string> = {}
): Record<string, string> {
  return Object.fromEntries(
    [...storeIDsByStateID(loadables)]
      .filter(
        ([stateID, storeIDs]) => storeIDs.size === 1 && !(stateID in enclosed)
      )
      .map(([stateID, storeIDs]) => [stateID, [...storeIDs][0]])
  );
}

/**
 * The state-file datasets the map above leaves out because their leaves now
 * load as several volumes, with those volumes. The restore names them as
 * split rather than as missing: every one of them is on screen.
 */
export function findSplitStateDatasets(
  loadables: readonly LoadableResult[]
): Record<string, string[]> {
  return Object.fromEntries(
    [...storeIDsByStateID(loadables)]
      .filter(([, storeIDs]) => storeIDs.size > 1)
      .map(([stateID, storeIDs]) => [stateID, [...storeIDs]])
  );
}

const stateLeavesOf = (loadables: readonly LoadableResult[]) =>
  loadables.flatMap((loadable) =>
    findStateFileLeaves(loadable.dataSource).map(
      (leaf) => [leaf.stateID, loadable.dataID] as const
    )
  );

const storeIDsByStateID = (loadables: readonly LoadableResult[]) =>
  new Map(
    [...groupBy(stateLeavesOf(loadables), ([stateID]) => stateID)].map(
      ([stateID, pairs]) => [
        stateID,
        new Set(pairs.map(([, storeID]) => storeID)),
      ]
    )
  );

// An instance outlives the batch that brought it: a grown collection's
// provenance must still name where its earlier members' bytes came from.
const instanceToDataSource = new WeakMap<Instance, DicomInstanceSource>();

const sourcesOf = (instances: readonly Instance[]) =>
  instances
    .map((instance) => instanceToDataSource.get(instance))
    .filter((src): src is DicomInstanceSource => src !== undefined);

/** What the import needs of its caller: the volumes a restored session saved. */
type ImportInstancesHooks = Required<Pick<ImportInstancesDeps, 'savedVolumes'>>;

/** Where the import saves provenance. */
type DatasetRegistry = Pick<
  ReturnType<typeof useDatasetStore>,
  'addDataSources'
>;

const loadableOf = (id: string, sources: DicomInstanceSource[]) =>
  asLoadableResult(id, { type: 'collection', sources }, 'image');

const savedVolumeIDOf = (source: DicomInstanceSource) => {
  const [leaf] = findStateFileLeaves(source);
  return leaf?.savedVolume ? leaf.stateID : undefined;
};

const savedVolumesOf = (sources: DicomInstanceSource[]) =>
  [
    ...groupBy(
      sources.filter((source) => savedVolumeIDOf(source) !== undefined),
      savedVolumeIDOf
    ).values(),
  ].map((members) => members.map((source) => source.instance));

/**
 * Saved volumes that loaded inside a larger volume, with that volume. A later
 * import never splits a loaded volume, and saved state placed on a grid that
 * starts elsewhere lands on other slices.
 */
const enclosedSavedVolumes = (
  volumes: Record<string, readonly Instance[]>,
  supplied: Record<string, readonly Instance[]>
) => {
  const landed = Object.entries(supplied).flatMap(([id, instances]) =>
    sourcesOf(instances).flatMap((source) => {
      const stateID = savedVolumeIDOf(source);
      return stateID === undefined ? [] : [{ stateID, id }];
    })
  );
  return Object.fromEntries(
    [...groupBy(landed, ({ stateID }) => stateID)].flatMap(
      ([stateID, members]) => {
        const ids = new Set(members.map(({ id }) => id));
        const [id] = ids;
        return ids.size === 1 && members.length < volumes[id].length
          ? [[stateID, id] as const]
          : [];
      }
    )
  );
};

/**
 * Commits the instances series by series. The series that committed are
 * loaded, so their datasets are reported beside the failures of the others.
 */
export function importDicomInstanceSources(
  sources: DicomInstanceSource[],
  importInstances = (instances: Instance[], hooks: ImportInstancesHooks) =>
    useDICOMStore().importInstances(instances, hooks),
  datasets: DatasetRegistry = useDatasetStore()
) {
  if (sources.length === 0)
    return { loadables: [], failures: [], enclosed: {} };

  sources.forEach((src) => instanceToDataSource.set(src.instance, src));

  const { volumes, supplied, failures } = importInstances(
    sources.map((src) => src.instance),
    { savedVolumes: savedVolumesOf(sources) }
  );
  // Every member reports back, so a grown collection saves its provenance
  // naming the copies its image reads. The result names only this import's
  // own sources, and no volume it brought none for.
  datasets.addDataSources(
    Object.entries(volumes).map(([id, instances]) =>
      loadableOf(id, sourcesOf(instances))
    )
  );
  return {
    loadables: Object.entries(supplied)
      .filter(([, instances]) => instances.length > 0)
      .map(([id, instances]) => loadableOf(id, sourcesOf(instances))),
    failures: failures.map(({ error, instances }) => ({
      error,
      sources: sourcesOf(instances),
    })),
    enclosed: enclosedSavedVolumes(volumes, supplied),
  };
}

/** Only the sources of a series that failed are blamed for its failure. */
function importDicomResults(sources: DicomInstanceSource[]) {
  const { loadables, failures, enclosed } = importDicomInstanceSources(sources);
  const results: ImportDataSourcesResult[] = [
    ...loadables,
    ...failures.map(({ error, sources: failed }) =>
      asErrorResult(
        error,
        failed.length === 1
          ? failed[0]
          : { type: 'collection', sources: failed }
      )
    ),
  ];
  return { results, enclosed };
}

type ImportPolicy = 'application' | 'volume-data';

/**
 * The two halves of a state-file restore: the handler that reads the manifest
 * out of the pipeline, and the step that applies it once the bases have
 * loaded.
 */
export type RestoreProcessors = {
  restoreStateFile: typeof restoreStateFile;
  completeStateFileRestore: typeof completeStateFileRestore;
};

export const appRestoreProcessors = (): RestoreProcessors => ({
  restoreStateFile,
  completeStateFileRestore,
});

async function processImportQueue(
  dataSources: DataSource[],
  handlers: ImportHandler[],
  importContext: ImportContext
) {
  const instanceSources: Array<{
    source: DicomInstanceSource;
    order: number[];
  }> = [];
  const configResults: ConfigResult[] = [];
  const stateFileSetups: StateFileSetupResult[] = [];
  const results: ImportDataSourcesResult[] = [];

  const queue = settledQueue<{ result: ImportResult; order: number[] }>();
  const enqueue = (src: DataSource, order: number[]) =>
    queue.add(
      evaluateChain(src, handlers, importContext)
        .catch((err) => asErrorResult(err, src))
        .then((result) => ({ result, order }))
    );

  dataSources
    .filter((src) => !shouldSkipImportSource(src))
    .forEach((src, index) => enqueue(src, [index]));

  for await (const { result, order } of queue.drain()) {
    switch (result.type) {
      case 'stateFileSetup':
        stateFileSetups.push(result);
      // fallthrough to handle dataSources
      case 'intermediate': {
        result.dataSources.forEach((src, childIndex) => {
          if (shouldSkipImportSource(src)) return;
          const childOrder = [...order, childIndex];
          if (src.type === 'dicom')
            instanceSources.push({ source: src, order: childOrder });
          else enqueue(src, childOrder);
        });
        break;
      }
      case 'config':
        configResults.push(result);
        try {
          // A session restored in this import keeps its own layout.
          await applyPreStateConfig(result.config, {
            keepLayout: importContext.restoredLayout === true,
          });
        } catch (err) {
          results.push(asErrorResult(ensureError(err), result.dataSource));
        }
        break;
      case 'ok':
      case 'error':
      case 'data':
        results.push(result);
        break;
      default:
        throw new Error(`Invalid result: ${result}`);
    }
  }

  return { instanceSources, configResults, stateFileSetups, results };
}

async function completeStateFileSetups(
  stateFileSetups: StateFileSetupResult[],
  restore: RestoreProcessors,
  loadableResults: LoadableResult[],
  {
    failedLeaves,
    enclosedDatasets,
  }: Pick<RestoreOptions, 'failedLeaves' | 'enclosedDatasets'>
) {
  const stateIDToStoreID = buildStateIDToStoreID(
    loadableResults,
    enclosedDatasets
  );
  const splitDatasets = findSplitStateDatasets(loadableResults);
  // Leaf stateIDs covered by a consolidated notice that actually ran: only
  // their errors may be suppressed by the import pipeline.
  const reportedStateIDs = new Set<string>();
  for (const setup of stateFileSetups) {
    try {
      await restore.completeStateFileRestore(
        setup.manifest,
        setup.stateFiles,
        stateIDToStoreID,
        {
          missingFiles: setup.missingFiles,
          failedLeaves,
          migration: setup.migration,
          splitDatasets,
          enclosedDatasets,
        }
      );
      setup.dataSources.forEach((src) => {
        findStateFileLeaves(src).forEach((leaf) =>
          reportedStateIDs.add(leaf.stateID)
        );
      });
      setup.missingFiles.forEach(({ stateID }) =>
        reportedStateIDs.add(stateID)
      );
    } catch (err) {
      // Auto-degrade to an ephemeral open: a mid-restore throw leaves the
      // already-loaded bases as plain datasets and the session's attached set
      // stays empty, so a later save prunes every launch-composition entry.
      // Restore steps already applied (layout, view bindings) are not rolled
      // back. One notice here; this setup's leaf errors stay unflagged so the
      // generic load-error dialog still names them.
      useMessageStore().addWarning(
        'Could not restore the saved session; opened its images instead',
        { details: ensureError(err).message }
      );
    }
  }
  return reportedStateIDs;
}

async function importDataSourcesWithPolicy(
  dataSources: DataSource[],
  policy: ImportPolicy,
  restore: RestoreProcessors = appRestoreProcessors()
): Promise<ImportDataSourcesResult[]> {
  const cleanupHandlers: Array<() => void> = [];
  const onCleanup = (fn: () => void) => {
    cleanupHandlers.push(fn);
  };
  const cleanup = () => {
    while (cleanupHandlers.length) cleanupHandlers.pop()!();
  };

  const importContext: ImportContext = {
    fetchFileCache: new Map(),
    archiveCache: new Map(),
    onCleanup,
    importDataSources: (sources: DataSource[]) =>
      importDataSourcesWithPolicy(sources, policy, restore),
  };

  // State files first: a manifest's top-level `segments` is also a config key.
  const applicationHandlers =
    policy === 'application'
      ? [restore.restoreStateFile, handleConfig, handleRemoteManifest]
      : [];

  const handlers = [
    handleCollections,

    openUriStream,

    // updating the file/uri type should be first step in the pipeline
    updateFileMimeType,
    updateUriType,
    // before extractArchive as .zip extension is part of state file check
    ...applicationHandlers,
    handleGoogleCloudStorage,
    handleAmazonS3,

    // stream handling
    // before downloadStream and extractArchive: a DICOM source reads its own
    // header, whether it is a file or a uri
    handleDicom,
    downloadStream,

    extractArchive,
    importSingleFile,
    // catch any unhandled resource
    unhandledResource,
  ];

  const { instanceSources, configResults, stateFileSetups, results } =
    await processImportQueue(dataSources, handlers, importContext);

  cleanup();

  const dicomInstanceSources = instanceSources
    .sort((a, b) => compareSourceOrder(a.order, b.order))
    .map(({ source }) => source);

  const { results: dicomResults, enclosed } =
    importDicomResults(dicomInstanceSources);
  results.push(...dicomResults);

  const loadableResults = results.filter(
    (r): r is LoadableResult => r.type === 'data'
  );

  // A DICOM dataset was published with its series commit, so adding it
  // again here would restore the membership that import saw rather than the
  // membership the series now holds.
  const published = new Set<ImportDataSourcesResult>(dicomResults);
  useDatasetStore().addDataSources(
    loadableResults.filter((result) => !published.has(result))
  );

  // Failed leaves (e.g. a 404'd uri member of a multi-leaf dataset) feed the
  // restore's consolidated notice: a dataset that still resolves from its
  // surviving leaves restores truncated and must say which sources failed.
  const failedLeaves = results
    .filter((r): r is ErrorResult => r.type === 'error')
    .flatMap((r) =>
      findStateFileLeaves(r.dataSource).map((leaf) => ({
        stateID: leaf.stateID,
        name: getDataSourceName(r.dataSource) ?? leaf.stateID,
      }))
    );

  const reportedStateIDs = await completeStateFileSetups(
    stateFileSetups,
    restore,
    loadableResults,
    { failedLeaves, enclosedDatasets: enclosed }
  );

  results.push(...applyConfigsPostState(configResults));

  // A failed state-file leaf is already counted in the restore's consolidated
  // missing-content notice, so this layer owns its reporting: it returns as an
  // accounted-for 'ok' result, never as an error. An 'error' result in the
  // return value therefore ALWAYS means "not yet surfaced to the user" —
  // callers own reporting exactly the errors they receive, and no failure is
  // reported twice.
  return results.map((result) => {
    if (result.type !== 'error') return result;
    const leaves = findStateFileLeaves(result.dataSource);
    const covered =
      leaves.length > 0 &&
      leaves.every((leaf) => reportedStateIDs.has(leaf.stateID));
    return covered ? asOkayResult(result.dataSource) : result;
  });
}

export function importDataSources(
  dataSources: DataSource[],
  restore: RestoreProcessors = appRestoreProcessors()
): Promise<ImportDataSourcesResult[]> {
  return importDataSourcesWithPolicy(dataSources, 'application', restore);
}

export function importVolumeDataSources(
  dataSources: DataSource[]
): Promise<ImportDataSourcesResult[]> {
  return importDataSourcesWithPolicy(dataSources, 'volume-data');
}

export function toDataSelection(loadable: LoadableVolumeResult) {
  const { dataID } = loadable;
  return dataID;
}

export function convertSuccessResultToDataSelection(result: ImportResult) {
  if (!isVolumeResult(result)) return null;
  return toDataSelection(result);
}
