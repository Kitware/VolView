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
  isLoadableResult,
  isVolumeResult,
} from '@/src/io/import/common';
import {
  DataSource,
  DicomInstanceSource,
  findStateFileLeaves,
  getDataSourceName,
} from '@/src/io/import/dataSource';
import handleDicom from '@/src/io/import/processors/handleDicom';
import extractArchive, {
  extractArchiveMember,
} from '@/src/io/import/processors/extractArchive';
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
import { ensureError, omit } from '@/src/utils';
import { findRegridded } from '@/src/io/state-file/imageGrids';
import { groupBy } from '@/src/dicom/core/collections/groupBy';
import type { Instance } from '@/src/dicom/core/instance/readInstance';
import { useDatasetStore } from '@/src/store/datasets';
import {
  useDICOMStore,
  type ImportInstancesDeps,
} from '@/src/store/datasets-dicom';
import { useMessageStore } from '@/src/store/messages';
import { shouldSkipImportSource } from '@/src/io/import/shouldSkipImportSource';
import { manifestDatasets, type Manifest } from '@/src/io/state-file/schema';
import { isCineImage } from '@/src/core/cine/isCineImage';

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
// dataset `loadedElsewhere` is left unmapped so restore reports it instead of
// binding annotations, layers, and views to the wrong slices.
export function buildStateIDToStoreID(
  loadables: readonly LoadableResult[],
  loadedElsewhere: Record<string, string> = {}
): Record<string, string> {
  return Object.fromEntries(
    [...storeIDsByStateID(loadables)]
      .filter(
        ([stateID, storeIDs]) =>
          storeIDs.size === 1 && !(stateID in loadedElsewhere)
      )
      .map(([stateID, storeIDs]) => [stateID, [...storeIDs][0]])
  );
}

/**
 * State-file datasets whose saved state has no target on its own grid, with
 * how they loaded: as several volumes (a series since split into
 * acquisitions), or as an `enclosed` saved volume inside a larger one. The
 * restore names them as loaded elsewhere rather than as missing.
 */
export function findLoadedElsewhere(
  loadables: readonly LoadableResult[],
  enclosed: ReadonlySet<string>
): Record<string, string> {
  const split = [...storeIDsByStateID(loadables)]
    .filter(([, storeIDs]) => storeIDs.size > 1)
    .map(([stateID, storeIDs]) => [
      stateID,
      `loaded as ${storeIDs.size} volumes`,
    ]);
  return {
    ...Object.fromEntries(
      [...enclosed].map((stateID) => [stateID, 'loaded inside a larger volume'])
    ),
    ...Object.fromEntries(split),
  };
}

// A shape drawn on a clip names its frame. One without a frame was drawn on a
// slice, unless a processing result put it on every frame of a clip.
const holdsSlicedShapes = ({ tools }: Manifest, stateID: string) =>
  [
    ...(tools?.rulers?.tools ?? []),
    ...(tools?.rectangles?.tools ?? []),
    ...(tools?.polygons?.tools ?? []),
  ].some(
    ({ imageID, frame, source }) =>
      imageID === stateID && frame === undefined && source === undefined
  );

/** Whether a session saved state on a dataset's slices: shapes or labelmaps. */
const holdsSliceState = (manifest: Manifest, stateID: string) =>
  holdsSlicedShapes(manifest, stateID) ||
  (manifest.imageSegments ?? []).some(
    ({ imageId, segments }) =>
      imageId === stateID &&
      segments.some(({ labelmap }) => labelmap !== undefined)
  ) ||
  (manifest.segmentationArtifacts ?? []).some(
    ({ parentImage }) => parentImage === stateID
  );

/**
 * State-file datasets that load as a clip but hold state saved on a volume's
 * slices: a file that loaded as a volume when the session was saved and plays
 * as a clip now. The restore names them as loaded elsewhere, so nothing saved
 * on them lands on the clip.
 */
export function findClipsSavedAsVolumes(
  manifests: readonly Manifest[],
  loadables: readonly LoadableResult[],
  isClip: (storeID: string) => boolean
): Record<string, string> {
  const loadedAs = buildStateIDToStoreID(loadables);
  const loadsAsClip = (stateID: string) =>
    stateID in loadedAs && isClip(loadedAs[stateID]);
  return Object.fromEntries(
    manifests.flatMap((manifest) =>
      manifestDatasets(manifest)
        .filter(({ id }) => loadsAsClip(id) && holdsSliceState(manifest, id))
        .map(({ id }) => [id, 'loaded as a clip'])
    )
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

const loadableOf = (id: string, sources: DicomInstanceSource[]) =>
  asLoadableResult(id, { type: 'collection', sources }, 'image');

const savedVolumeIDOf = (source: DicomInstanceSource) => {
  const [leaf] = findStateFileLeaves(source);
  return leaf?.savedVolume ? leaf.stateID : undefined;
};

/** The members of each volume a restored session saved, by its state ID. */
const savedVolumesOf = (sources: DicomInstanceSource[]) =>
  [
    ...groupBy(
      sources.flatMap((source) => {
        const stateID = savedVolumeIDOf(source);
        return stateID === undefined ? [] : [{ stateID, source }];
      }),
      ({ stateID }) => stateID
    ),
  ].map(([stateID, members]) => ({
    stateID,
    instances: members.map(({ source }) => source.instance),
  }));

/** The file or URI at the root of a source's provenance, else the source. */
const originOf = (source: DataSource): unknown => {
  let root = source;
  while (root.parent) root = root.parent;
  if (root.type === 'file') return root.file;
  if (root.type === 'uri') return root.uri;
  return root;
};

/**
 * A source key does not name a file's folder, so two different files of one
 * batch can share it. The later one loses its key and is known by itself.
 */
function separateSharedKeys(sources: DicomInstanceSource[]) {
  const origins = new Map<string, unknown>();
  return sources.map((src) => {
    const { key, ...unkeyed } = src.instance;
    if (key === undefined) return src;
    const origin = originOf(src);
    if (!origins.has(key)) origins.set(key, origin);
    if (origins.get(key) === origin) return src;
    return { ...src, instance: Object.freeze(unkeyed) };
  });
}

/**
 * Commits the instances series by series. The series that committed are
 * loaded, so their datasets are reported beside the failures of the others.
 * `published` names every member of each committed volume, so a grown
 * collection saves its provenance naming the copies its image reads;
 * `loadables` names only this import's own sources, and no volume it brought
 * none for.
 */
export function importDicomInstanceSources(
  batch: DicomInstanceSource[],
  importInstances = (
    instances: Instance[],
    hooks: Required<Pick<ImportInstancesDeps, 'savedVolumes'>>
  ) => useDICOMStore().importInstances(instances, hooks)
) {
  if (batch.length === 0)
    return {
      loadables: [],
      published: [],
      failures: [],
      enclosed: new Set<string>(),
    };

  const sources = separateSharedKeys(batch);
  sources.forEach((src) => instanceToDataSource.set(src.instance, src));

  const saved = savedVolumesOf(sources);
  const { volumes, supplied, failures, enclosedSavedVolumes } = importInstances(
    sources.map((src) => src.instance),
    { savedVolumes: saved.map(({ instances }) => instances) }
  );
  return {
    published: Object.entries(volumes).map(([id, instances]) =>
      loadableOf(id, sourcesOf(instances))
    ),
    loadables: Object.entries(supplied)
      .filter(([, instances]) => instances.length > 0)
      .map(([id, instances]) => loadableOf(id, sourcesOf(instances))),
    failures: failures.map(({ error, instances }) => ({
      error,
      sources: sourcesOf(instances),
    })),
    // The state IDs of saved volumes that loaded inside a larger volume.
    enclosed: new Set(
      enclosedSavedVolumes.map((index) => saved[index].stateID)
    ),
  };
}

/** Only the sources of a series that failed are blamed for its failure. */
function importDicomResults(sources: DicomInstanceSource[]) {
  const { loadables, published, failures, enclosed } =
    importDicomInstanceSources(sources);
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
  return { results, published, enclosed };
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
    enclosed,
  }: Pick<RestoreOptions, 'failedLeaves'> & { enclosed: ReadonlySet<string> }
) {
  // A plain import has no state file to restore.
  if (stateFileSetups.length === 0) return new Set<string>();
  const loadedElsewhere = {
    ...findClipsSavedAsVolumes(
      stateFileSetups.map(({ manifest }) => manifest),
      loadableResults,
      isCineImage
    ),
    ...findLoadedElsewhere(loadableResults, enclosed),
  };
  const loadedStoreIDs = buildStateIDToStoreID(
    loadableResults,
    loadedElsewhere
  );
  // Leaf stateIDs covered by a consolidated notice that actually ran: only
  // their errors may be suppressed by the import pipeline.
  const reportedStateIDs = new Set<string>();
  for (const setup of stateFileSetups) {
    try {
      // Nothing saved on an image whose grid moved can land where it was.
      const regridded = findRegridded(setup.manifest, loadedStoreIDs);
      await restore.completeStateFileRestore(
        setup.manifest,
        setup.stateFiles,
        omit(loadedStoreIDs, Object.keys(regridded)),
        {
          missingFiles: setup.missingFiles,
          failedLeaves,
          migration: setup.migration,
          loadedElsewhere: { ...loadedElsewhere, ...regridded },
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

    extractArchiveMember,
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

  const otherLoadables = results.filter(isLoadableResult);
  const {
    results: dicomResults,
    published,
    enclosed,
  } = importDicomResults(dicomInstanceSources);
  results.push(...dicomResults);
  // DICOM datasets save the membership their series now holds, not just
  // what this import brought.
  useDatasetStore().addDataSources([...published, ...otherLoadables]);

  const loadableResults = results.filter(isLoadableResult);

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
    { failedLeaves, enclosed }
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
