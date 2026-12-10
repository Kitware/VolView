import {
  DataSourceType,
  Manifest,
  ManifestSchema,
  manifestDatasets,
} from '@/src/io/state-file/schema';
import {
  asErrorResult,
  ImportHandler,
  StateFileSetupResult,
} from '@/src/io/import/common';
import type { DataSource } from '@/src/io/import/dataSource';
import { MANIFEST, isStateFile } from '@/src/io/state-file/serialize';
import { omit, partition, pick, getURLBasename } from '@/src/utils';
import { basename } from '@/src/utils/path';
import { planLabelmapSources } from '@/src/io/import/labelmapImports';
import { deserializeSegmentation } from '@/src/segmentation/io/stateFile';
import { useSegmentStore } from '@/src/segmentation/segments';
import { useToolStore } from '@/src/store/tools';
import { useLayersStore } from '@/src/store/datasets-layers';
import { extractFilesFromZip } from '@/src/io/zip';
import type { FileEntry } from '@/src/io/types';
import { Skip } from '@/src/utils/evaluateChain';
import { isRestorableLayout, useViewStore } from '@/src/store/views';
import { layoutViewIds } from '@/src/utils/layoutEditing';
import { useViewConfigStore } from '@/src/store/view-configs';
import {
  migrateManifest,
  type ManifestMigration,
} from '@/src/io/state-file/migrations';
import { useMessageStore } from '@/src/store/messages';

type LeafSourceContext = {
  byId: Record<number, DataSourceType>;
  datasetFilePath: Record<string, string> | undefined;
  pathToFile: Record<string, File>;
  /**
   * One source per saved uri, shared by every archive member under it, so a
   * session saved again lists the uri once.
   */
  uriSources: Map<number, DataSource>;
  onMissingFile?: (path: string) => void;
};

function resolveFileLeaf(
  src: Extract<DataSourceType, { type: 'file' }>,
  { datasetFilePath, pathToFile, onMissingFile }: LeafSourceContext
): DataSource[] {
  const filePath = datasetFilePath?.[src.fileId];
  const file = filePath ? pathToFile[filePath] : undefined;
  if (file) {
    return [{ type: 'file', file, fileType: src.fileType }];
  }
  // Missing members must be reported even if surviving files resolve the dataset.
  onMissingFile?.(filePath ?? String(src.fileId));
  return [];
}

function resolveToLeafSources(
  id: number,
  context: LeafSourceContext
): DataSource[] {
  const src = context.byId[id];
  if (!src) return [];

  switch (src.type) {
    case 'uri': {
      const resolved = context.uriSources.get(id) ?? {
        type: 'uri',
        uri: src.uri,
        name: src.name ?? getURLBasename(src.uri) ?? src.uri,
        mime: src.mime,
      };
      context.uriSources.set(id, resolved);
      return [resolved];
    }

    case 'file':
      return resolveFileLeaf(src, context);

    case 'archive':
      return resolveToLeafSources(src.parent, context).map(
        (parent): DataSource => ({ type: 'archive', path: src.path, parent })
      );

    case 'collection':
      return src.sources.flatMap((sourceId) =>
        resolveToLeafSources(sourceId, context)
      );

    default:
      return [];
  }
}

const dataSourcesById = (manifest: Manifest): Record<number, DataSourceType> =>
  Object.fromEntries(manifest.dataSources.map((ds) => [ds.id, ds]));

const leafDataSourceDisplayNames = (
  source: Exclude<DataSourceType, { type: 'collection' }>,
  datasetFilePath: Record<string, string> | undefined
) => {
  if (source.type === 'uri') {
    return [source.name ?? getURLBasename(source.uri) ?? source.uri];
  }
  if (source.type === 'file') {
    const path = datasetFilePath?.[source.fileId];
    return path ? [basename(path)] : [];
  }
  return [basename(source.path)];
};

const dataSourceDisplayNames = (
  id: number,
  byId: Record<number, DataSourceType>,
  datasetFilePath: Record<string, string> | undefined,
  visiting = new Set<number>()
): string[] => {
  if (visiting.has(id)) return [];
  const src = byId[id];
  if (!src) return [];

  const nextVisiting = new Set(visiting).add(id);
  if (src.type !== 'collection') {
    return leafDataSourceDisplayNames(src, datasetFilePath);
  }
  return src.sources.flatMap((sourceId) =>
    dataSourceDisplayNames(sourceId, byId, datasetFilePath, nextVisiting)
  );
};

const summarizeDataSource = (
  id: number,
  byId: Record<number, DataSourceType>,
  datasetFilePath: Record<string, string> | undefined,
  fallback: string
): string => {
  const names = [...new Set(dataSourceDisplayNames(id, byId, datasetFilePath))];
  if (names.length === 0) return fallback;
  if (names.length <= 3) return names.join(', ');
  return `${names.slice(0, 2).join(', ')}, … (${names.length} files)`;
};

/** A remote leaf's uri and the archive members down to it, so repeats can be dropped. */
const remoteChain = (src: DataSource): string[] | undefined => {
  if (src.type === 'uri') return [src.uri];
  if (src.type !== 'archive') return undefined;
  const parent = remoteChain(src.parent);
  return parent && [...parent, src.path];
};

function prepareLeafDataSources(manifest: Manifest, datasetFiles: FileEntry[]) {
  const byId = dataSourcesById(manifest);

  const pathToFile: Record<string, File> = Object.fromEntries(
    datasetFiles.map((f) => [f.archivePath, f.file])
  );
  // A file keeps the time it was saved with, so it is known as the same source.
  manifest.dataSources.forEach((src) => {
    if (src.type !== 'file' || src.lastModified === undefined) return;
    const path = manifest.datasetFilePath?.[src.fileId];
    const file = path ? pathToFile[path] : undefined;
    if (!path || !file) return;
    pathToFile[path] = new File([file], file.name, {
      lastModified: src.lastModified,
    });
  });

  const datasets = manifestDatasets(manifest);
  const uriSources = new Map<number, DataSource>();

  const missingFiles: Array<{ stateID: string; path: string }> = [];
  const dataSources = [
    ...datasets,
    ...planLabelmapSources(manifest).leaves,
  ].flatMap((ds) => {
    const sources = resolveToLeafSources(ds.dataSourceId, {
      byId,
      datasetFilePath: manifest.datasetFilePath,
      pathToFile,
      uriSources,
      onMissingFile: (path) => missingFiles.push({ stateID: ds.id, path }),
    });

    const seen = new Set<string>();
    const uniqueSources = sources.filter((src) => {
      const chain = remoteChain(src);
      if (chain === undefined) return true;
      const key = JSON.stringify(chain);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    // A collection is a volume VolView assembled; a backend dataset per file is not.
    const savedVolume = byId[ds.dataSourceId]?.type === 'collection';
    return uniqueSources.map((src) => ({
      ...src,
      stateFileLeaf: {
        stateID: ds.id,
        ...(savedVolume ? { savedVolume } : {}),
      },
    }));
  });

  return { dataSources, missingFiles };
}

const defaultRestoredDataset = (
  primarySelection: string | undefined,
  datasets: { id: string }[],
  stateIDToStoreID: Record<string, string>
) => {
  const primary = primarySelection
    ? stateIDToStoreID[primarySelection]
    : undefined;
  const first = datasets.find((ds) => ds.id in stateIDToStoreID);
  return primary ?? (first ? stateIDToStoreID[first.id] : undefined);
};

type RestoreServices = {
  addWarning?: ReturnType<typeof useMessageStore>['addWarning'];
  views?: Pick<
    ReturnType<typeof useViewStore>,
    'bindViewsToData' | 'setDataForAllViews' | 'setDataForView'
  >;
  restoreSegmentation?: typeof deserializeSegmentation;
};

export type RestoreOptions = {
  missingFiles?: Array<{ stateID: string; path: string }>;
  failedLeaves?: Array<{ stateID: string; name: string }>;
  migration?: ManifestMigration;
  /** State dataset id to how it loaded where its saved state has no target. */
  loadedElsewhere?: Record<string, string>;
};

const restoreOptions = ({
  missingFiles = [],
  failedLeaves = [],
  migration,
  loadedElsewhere = {},
}: RestoreOptions = {}) => ({
  missingFiles,
  failedLeaves,
  migration,
  loadedElsewhere,
});

export const createStateFileRestorer = ({
  addWarning = (title, options) => useMessageStore().addWarning(title, options),
  views,
  restoreSegmentation = deserializeSegmentation,
}: RestoreServices = {}) =>
  async function restoreState(
    manifest: Manifest,
    stateFiles: FileEntry[],
    stateIDToStoreID: Record<string, string>,
    options?: RestoreOptions
  ) {
    const { missingFiles, failedLeaves, migration, loadedElsewhere } =
      restoreOptions(options);
    const viewStore = views ?? useViewStore();
    const byId = dataSourcesById(manifest);
    const datasets = manifestDatasets(manifest);
    const imageName = (imageId: string) => {
      const dataset = datasets.find(({ id }) => id === imageId);
      return dataset
        ? summarizeDataSource(
            dataset.dataSourceId,
            byId,
            manifest.datasetFilePath,
            imageId
          )
        : imageId;
    };
    const unresolvedDatasets = datasets.filter(
      (ds) => !(ds.id in stateIDToStoreID)
    );

    // Registries first: masks and shapes name the segment identities minted here.
    const resolveSegment = useSegmentStore().deserialize(
      manifest,
      stateIDToStoreID
    );

    // Restore camera and contrast before asynchronous mask decoding.
    useViewConfigStore().deserializeAll(
      manifest,
      stateIDToStoreID,
      resolveSegment
    );
    Object.entries(stateIDToStoreID).forEach(([stateID, storeID]) => {
      viewStore.bindViewsToData(stateID, storeID, manifest);
    });

    const defaultStoreID = defaultRestoredDataset(
      manifest.primarySelection,
      datasets,
      stateIDToStoreID
    );

    if (defaultStoreID !== undefined) {
      if (!manifest.viewByID) {
        viewStore.setDataForAllViews(defaultStoreID, manifest.activeView);
      } else {
        // A saved view whose image could not be restored uses the default image.
        const unresolvedIDs = new Set(unresolvedDatasets.map((ds) => ds.id));
        Object.entries(manifest.viewByID).forEach(([viewID, view]) => {
          if (
            typeof view.dataID === 'string' &&
            unresolvedIDs.has(view.dataID)
          ) {
            viewStore.setDataForView(viewID, defaultStoreID);
          }
        });
      }
    }

    const { skipped: skippedLabelmaps } = await restoreSegmentation({
      manifest,
      stateFiles,
      dataIDMap: stateIDToStoreID,
      resolveSegment,
      labelmapSources: planLabelmapSources(manifest).sources,
    });

    useLayersStore().deserialize(manifest, stateIDToStoreID);

    useToolStore().deserialize(manifest, resolveSegment, stateIDToStoreID);

    const notRestoredOn = (id: string, loadedAs: string) =>
      `- image: ${imageName(id)} (${loadedAs}; the annotations, segmentations, ` +
      'layers and view settings saved on it were not restored)';
    const isLoadedElsewhere = (id: string | undefined) =>
      id !== undefined && id in loadedElsewhere;
    // Saved state has no target on its own grid when its dataset loads as
    // several volumes or inside a larger one.
    const [elsewhere, unresolvedHere] = partition(
      ({ id }) => isLoadedElsewhere(id),
      unresolvedDatasets
    );
    const missingBases = unresolvedHere.map(({ id }) => imageName(id));
    const notRestored = elsewhere.map(({ id }) =>
      notRestoredOn(id, loadedElsewhere[id])
    );
    // Datasets that loaded, here or elsewhere, need member notices;
    // unresolved datasets are named above.
    const loadedSomewhere = (stateID: string) =>
      stateID in stateIDToStoreID || isLoadedElsewhere(stateID);
    const missingMembers = missingFiles
      .filter(({ stateID }) => loadedSomewhere(stateID))
      .map(
        ({ path }) => `- file: ${basename(path)} (dataset restored without it)`
      );
    // Report failed members only for surviving datasets in this manifest.
    const manifestStateIDs = new Set(datasets.map((ds) => ds.id));
    const failedMembers = [
      ...new Set(
        failedLeaves
          .filter(
            ({ stateID }) =>
              loadedSomewhere(stateID) && manifestStateIDs.has(stateID)
          )
          .map(
            ({ name }) =>
              `- file: ${name} (failed to load; dataset restored without it)`
          )
      ),
    ];
    const missing = [
      ...missingBases.map((name) => `- image: ${name}`),
      ...notRestored,
      ...missingMembers,
      ...failedMembers,
      ...[
        ...(migration?.droppedMasks ?? []),
        // Their image line already names them.
        ...skippedLabelmaps.filter(
          ({ parentImage }) => !isLoadedElsewhere(parentImage)
        ),
      ].map(({ name, reason }) => `- labelmap: ${name} (${reason})`),
    ];
    if (missing.length > 0) {
      addWarning('Some scene content could not be restored', {
        details: missing.join('\n'),
      });
    }
  };

export const completeStateFileRestore = createStateFileRestorer();

async function parseManifestFromZip(file: File) {
  const stateFileContents = await extractFilesFromZip(file);

  const [manifests, restOfStateFile] = partition(
    (dataFile) => dataFile.file.name === MANIFEST,
    stateFileContents
  );

  if (manifests.length !== 1) {
    throw new Error('State file does not have exactly 1 manifest');
  }

  const manifestString = await manifests[0].file.text();
  return { manifestString, stateFiles: restOfStateFile };
}

async function parseManifestFromJson(file: File) {
  const manifestString = await file.text();
  return { manifestString, stateFiles: [] as FileEntry[] };
}

// Only the panes of a restored layout get views, so other saved views must not
// bind data or settings. A rejected layout keeps the current views instead.
const withLayoutViews = (manifest: Manifest) => {
  const saved = manifest.viewByID;
  if (!saved) return manifest;
  if (!isRestorableLayout(manifest.layout, saved))
    return omit(manifest, ['viewByID', 'activeView', 'isActiveViewMaximized']);
  return {
    ...manifest,
    viewByID: pick(saved, ...layoutViewIds(manifest.layout)),
  };
};

export const restoreStateFile: ImportHandler = async (dataSource, context) => {
  if (dataSource.type === 'file' && (await isStateFile(dataSource.file))) {
    const isJson = dataSource.fileType === 'application/json';
    const { manifestString, stateFiles } = isJson
      ? await parseManifestFromJson(dataSource.file)
      : await parseManifestFromZip(dataSource.file);

    // Parse/validate BEFORE applying any restore: a file that fails here
    // opened nothing, so the live session must stay exactly as it was.
    let manifest: Manifest;
    let migration: ManifestMigration;
    try {
      const migrated = migrateManifest(manifestString);
      manifest = withLayoutViews(ManifestSchema.parse(migrated.manifest));
      migration = migrated.migration;
    } catch (e) {
      return asErrorResult(
        new Error(`Unsupported state file schema or version: ${e}`),
        dataSource
      );
    }

    if (useViewStore().deserializeLayout(manifest) && context)
      context.restoredLayout = true;

    const { dataSources, missingFiles } = prepareLeafDataSources(
      manifest,
      stateFiles
    );
    return {
      type: 'stateFileSetup',
      dataSources,
      manifest,
      migration,
      stateFiles,
      missingFiles,
    } as StateFileSetupResult;
  }
  return Skip;
};
