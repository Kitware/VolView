import { defineStore } from 'pinia';
import { computed, shallowRef } from 'vue';
import { isRegularImage } from '@/src/utils/dataSelection';
import { DataSource, isRemoteDataSource } from '@/src/io/import/dataSource';
import { useDICOMStore } from '@/src/store/datasets-dicom';
import { useImageStore } from '@/src/store/datasets-images';
import * as Schema from '@/src/io/state-file/schema';
import { useLayersStore } from '@/src/store/datasets-layers';
import { useModelStore } from '@/src/store/datasets-models';
import { useViewConfigStore } from '@/src/store/view-configs';
import { useImageStatsStore } from '@/src/store/image-stats';
import { getDatasetTag } from '@/src/dicom/core/metadata/datasetAccess';
import { Tags } from '@/src/dicom/core/metadata/dicomTags';
import { trimDicomPadding } from '@/src/dicom/core/utils';
import type { Instance } from '@/src/dicom/core/instance/readInstance';

export const DataType = {
  Image: 'Image',
  Model: 'Model',
};

interface LoadedData {
  dataID: string;
  dataSource: DataSource;
}

function dicomInstanceIdentity(instance: Instance): string | undefined {
  const sopInstanceUID = trimDicomPadding(
    getDatasetTag(instance.dataset, Tags.SOPInstanceUID) ?? ''
  );
  return sopInstanceUID ? `dicom:${sopInstanceUID}` : undefined;
}

function sourceIdentity(dataSource: DataSource): string | undefined {
  if (dataSource.type === 'dicom') {
    const identity = dicomInstanceIdentity(dataSource.instance);
    if (identity) return identity;
  }

  if (dataSource.type === 'uri') return `uri:${dataSource.uri}`;
  if (dataSource.type === 'archive') {
    const parent = sourceIdentity(dataSource.parent);
    return parent ? `archive:${parent}:${dataSource.path}` : undefined;
  }
  if (dataSource.type === 'file') {
    if (dataSource.parent) return sourceIdentity(dataSource.parent);
    const relativePath = dataSource.file.webkitRelativePath || '';
    return [
      'file',
      relativePath,
      dataSource.file.name,
      dataSource.file.size,
      dataSource.file.lastModified,
      dataSource.file.type,
    ].join(':');
  }
  if (dataSource.parent) return sourceIdentity(dataSource.parent);
  return undefined;
}

// Remote provenance survives a merge: it is the copy that can be re-fetched
// when the session is restored.
const preferRemote = (incoming: DataSource, kept: DataSource) =>
  isRemoteDataSource(incoming) && !isRemoteDataSource(kept);

/**
 * The incoming collection names every member the dataset now covers, so it
 * decides membership: a member the dataset no longer holds (moved to a sibling
 * volume by a replan) is dropped. The existing collection only contributes a
 * retained copy of a member unless the incoming source adds remote provenance.
 */
function mergeCollectionSources(
  existing: DataSource,
  incoming: DataSource
): DataSource {
  if (existing.type !== 'collection' || incoming.type !== 'collection') {
    return preferRemote(incoming, existing) ? incoming : existing;
  }

  const priorByIdentity = new Map<string, DataSource>();
  existing.sources.forEach((source) => {
    const identity = sourceIdentity(source);
    if (identity !== undefined && !priorByIdentity.has(identity))
      priorByIdentity.set(identity, source);
  });

  const merged: DataSource[] = [];
  const indexByIdentity = new Map<string, number>();
  const seenByReference = new Set<DataSource>();

  incoming.sources.forEach((source) => {
    const identity = sourceIdentity(source);
    if (identity === undefined) {
      if (!seenByReference.has(source)) {
        seenByReference.add(source);
        merged.push(source);
      }
      return;
    }

    const existingIndex = indexByIdentity.get(identity);
    if (existingIndex !== undefined) {
      if (preferRemote(source, merged[existingIndex]))
        merged[existingIndex] = source;
      return;
    }

    const prior = priorByIdentity.get(identity);
    indexByIdentity.set(identity, merged.length);
    merged.push(prior && !preferRemote(source, prior) ? prior : source);
  });

  return { type: 'collection', sources: merged };
}

// Saving a local archive whole would also save members the user deleted.
const parentToSave = ({ parent }: DataSource) =>
  parent?.type === 'archive' && !isRemoteDataSource(parent)
    ? undefined
    : parent;

function createIdGenerator() {
  let nextId = 1;
  return () => nextId++;
}

function serializeLoadedData(loadedDataSources: Array<LoadedData>) {
  const nextId = createIdGenerator();
  const dataSourceToId = new Map<DataSource, number>();
  // topologically ordered ancestor -> descendant
  const serializedDependencies: Array<Schema.DataSourceType> = [];
  const dataIDToDataSourceID: Record<string, number> = {};
  const files: Record<string, File> = {};
  const fileToSourceId = new Map<File, number>();

  function serializeDataSource(ds: DataSource): number {
    if (dataSourceToId.has(ds)) {
      return dataSourceToId.get(ds)!;
    }

    // don't need to serialize all parents, just the ones that are necessary.
    const { type } = ds;
    if (type === 'file') {
      const parent = parentToSave(ds);
      if (parent !== undefined) {
        return serializeDataSource(parent);
      }

      const existingFile = fileToSourceId.get(ds.file);
      if (existingFile !== undefined) return existingFile;
      const id = nextId();
      dataSourceToId.set(ds, id);
      fileToSourceId.set(ds.file, id);

      const fileId = nextId();
      files[fileId] = ds.file;
      serializedDependencies.push({
        id,
        type: 'file',
        fileId,
        fileType: ds.fileType,
      });
      return id;
    }

    if (type === 'archive') {
      const parentId = serializeDataSource(ds.parent);
      const id = nextId();
      dataSourceToId.set(ds, id);

      serializedDependencies.push({
        id,
        type: 'archive',
        path: ds.path,
        parent: parentId,
      });
      return id;
    }

    if (type === 'uri') {
      const id = nextId();
      dataSourceToId.set(ds, id);

      serializedDependencies.push({
        id,
        type: 'uri',
        name: ds.name,
        uri: ds.uri,
        mime: ds.mime,
      });
      return id;
    }

    if (type === 'collection') {
      const id = nextId();
      dataSourceToId.set(ds, id);

      serializedDependencies.push({
        id,
        type: 'collection',
        sources: ds.sources.map((src) => serializeDataSource(src)),
      });
      return id;
    }

    if (type === 'dicom') {
      // An instance derives from the parent. Just return the serialized parent.
      if (ds.parent) {
        return serializeDataSource(ds.parent);
      }
      throw new Error('DICOM instance does not have a parent');
    }

    throw new Error(`Invalid data source type: ${type as string}`);
  }

  loadedDataSources.forEach(({ dataID, dataSource }) => {
    const id = serializeDataSource(dataSource);
    dataIDToDataSourceID[dataID] = id;
  });

  return {
    serializedDependencies,
    dataIDToDataSourceID,
    files,
  };
}

export const useDatasetStore = defineStore('dataset', () => {
  const imageStore = useImageStore();
  const dicomStore = useDICOMStore();
  const layersStore = useLayersStore();
  const modelStore = useModelStore();

  // --- state --- //

  const loadedData = shallowRef<Array<LoadedData>>([]);

  // --- getters --- //

  const idsAsSelections = computed(() => {
    const volumeKeys = Object.keys(dicomStore.volumeInfo);
    const images = imageStore.idList.filter((id) => isRegularImage(id));
    return [...volumeKeys, ...images];
  });

  // Provenance lookup by dataset id: the loaded volume's `DataSource` (its
  // parent chain records where every byte came from). The input mint
  // reads this to author a bound input's verbatim URIs; a volume with no URI
  // ancestor here is not bindable. Returns undefined for an unknown id.
  const dataSourceByID = computed(
    () => new Map(loadedData.value.map((d) => [d.dataID, d.dataSource]))
  );
  const getDataSource = (
    id: string | null | undefined
  ): DataSource | undefined => (id ? dataSourceByID.value.get(id) : undefined);

  // --- actions --- //

  async function serialize(stateFile: Schema.StateFile) {
    const { manifest, zip } = stateFile;

    const { serializedDependencies, dataIDToDataSourceID, files } =
      serializeLoadedData(loadedData.value);

    // save datasets and data sources
    manifest.datasets = loadedData.value.map(({ dataID }) => ({
      id: dataID,
      dataSourceId: dataIDToDataSourceID[dataID],
    }));
    manifest.dataSources = serializedDependencies;

    // add any locally loaded files
    if (Object.keys(files).length > 0) {
      manifest.datasetFilePath = {};
      Object.entries(files).forEach(([fileId, file]) => {
        const filePath = `data/${fileId}/${file.name}`;
        zip.file(filePath, file);
        manifest.datasetFilePath![fileId] = filePath;
      });
    }
  }

  const remove = (id: string | null) => {
    if (!id) return;
    // Prune the provenance entry too, or `serialize` re-emits the removed
    // dataset (e.g. the temp dataset a segmentation consumed at restore) as a
    // dangling manifest entry that a later restore fetches as a visible
    // Anonymous volume.
    loadedData.value = loadedData.value.filter((d) => d.dataID !== id);
    dicomStore.deleteVolume(id);
    layersStore.remove(id);
    useViewConfigStore().removeData(id);
    useImageStatsStore().removeData(id);
    // Cache eviction disposes the VTK object after Vue has flushed consumers.
    // Run every other synchronous reference cleanup before starting eviction.
    imageStore.deleteData(id);
  };

  const removeAll = () => {
    // Create a copy to avoid iteration issue while removing data
    const imageIdCopy = [...imageStore.idList];
    imageIdCopy.forEach((id) => {
      remove(id);
    });

    const modelIdCopy = [...modelStore.idList];
    modelIdCopy.forEach((id) => {
      remove(id);
    });
  };

  function addDataSources(sources: Array<LoadedData>) {
    // Re-importing the same data yields the same dataID (e.g. the same DICOM
    // series dragged in twice). Keep one dataset entry and let the incoming
    // collection, which names every member the volume now holds, decide its
    // provenance. Duplicate DICOM instances are keyed by SOP Instance UID,
    // preferring remote provenance when both local and remote forms exist.
    const byId = new Map(loadedData.value.map((d) => [d.dataID, d]));
    sources.forEach((d) => {
      const existing = byId.get(d.dataID);
      if (!existing) {
        byId.set(d.dataID, d);
        return;
      }
      byId.set(d.dataID, {
        dataID: d.dataID,
        dataSource: mergeCollectionSources(existing.dataSource, d.dataSource),
      });
    });
    loadedData.value = [...byId.values()];
  }

  return {
    idsAsSelections,
    getDataSource,
    addDataSources,
    serialize,
    remove,
    removeAll,
  };
});
