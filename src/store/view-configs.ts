import { defineStore } from 'pinia';
import { getLayerId } from '@/src/utils/layers';
import { OBLIQUE_SUB_VIEWS } from '@/src/constants';

import useViewSliceStore from './view-configs/slicing';
import {
  sharesSourceWindowing,
  useWindowingStore,
} from './view-configs/windowing';
import useLayerColoringStore from './view-configs/layers';
import useViewCameraStore from './view-configs/camera';
import useVolumeColoringStore from './view-configs/volume-coloring';
import useCinePlaybackStore from './view-configs/cine-playback';
import { useEnFaceViewStore } from '@/src/enface/store';
import { StateFile, ViewConfig } from '../io/state-file/schema';
import type { SegmentResolver } from '@/src/segmentation/segments';
import type { ViewInfo } from '@/src/types/views';

// Oblique viewers own these synthetic view IDs for their four renderers.
const OWNED_SUFFIXES = ['', ...Object.values(OBLIQUE_SUB_VIEWS)];

type PerViewConfigs = {
  removeView: (viewID: string) => void;
  copyView: (sourceID: string, targetID: string) => void;
  removeData: (dataID: string, viewID?: string) => void;
  serialize: (stateFile: StateFile) => void;
  deserialize: (
    viewID: string,
    config: Record<string, ViewConfig>,
    resolveSegment: SegmentResolver
  ) => void;
};

/**
 * This store saves view configuration that is associated with a specific
 * view. The key is a synthetic id generated from the view ID and data ID.
 */
export const useViewConfigStore = defineStore('viewConfig', () => {
  const viewSliceStore = useViewSliceStore();
  const windowingStore = useWindowingStore();
  const layerColoringStore = useLayerColoringStore();
  const viewCameraStore = useViewCameraStore();
  const volumeColoringStore = useVolumeColoringStore();
  const cinePlaybackStore = useCinePlaybackStore();
  const enFaceViewStore = useEnFaceViewStore();

  // Every per-view store, so copy, remove and save cannot miss one.
  const perViewStores: PerViewConfigs[] = [
    viewSliceStore,
    windowingStore,
    layerColoringStore,
    viewCameraStore,
    volumeColoringStore,
    cinePlaybackStore,
    enFaceViewStore,
  ];

  const removeView = (viewID: string) => {
    OWNED_SUFFIXES.forEach((suffix) =>
      perViewStores.forEach((store) => store.removeView(viewID + suffix))
    );
  };

  const removeData = (dataID: string, viewID?: string) => {
    perViewStores.forEach((store) => store.removeData(dataID, viewID));
  };

  const serialize = (stateFile: StateFile) => {
    perViewStores.forEach((store) => store.serialize(stateFile));
  };

  const deserialize = (
    viewID: string,
    config: Record<string, ViewConfig>,
    dataIDMap: Record<string, string>,
    resolveSegment: SegmentResolver
  ) => {
    const updatedConfig: Record<string, ViewConfig> = {};
    Object.entries(config).forEach(([dataID, viewConfig]) => {
      const newDataID = dataIDMap[dataID];
      // A dataset that failed to restore has no new id to carry its config.
      if (newDataID) updatedConfig[newDataID] = viewConfig;
    });
    perViewStores.forEach((store) =>
      store.deserialize(viewID, updatedConfig, resolveSegment)
    );
  };

  const deserializeAll = (
    manifest: StateFile['manifest'],
    dataIDMap: Record<string, string>,
    resolveSegment: SegmentResolver
  ) => {
    // Layer images are rebuilt after view settings are restored.
    const configIDMap = { ...dataIDMap };
    manifest.parentToLayers?.forEach(
      ({ selectionKey, sourceSelectionKeys }) => {
        const parent = dataIDMap[selectionKey];
        if (!parent) return;
        sourceSelectionKeys.forEach((sourceKey) => {
          const source = dataIDMap[sourceKey];
          if (!source) return;
          configIDMap[getLayerId(selectionKey, sourceKey)] = getLayerId(
            parent,
            source
          );
        });
      }
    );

    layerColoringStore.deserializeDisplayConfigs(
      manifest.layerDisplay ?? {},
      configIDMap
    );

    Object.entries(manifest.viewByID ?? {}).forEach(([viewID, view]) => {
      if (view.config) {
        deserialize(viewID, view.config, configIDMap, resolveSegment);
      }
    });
  };

  const copyView = (sourceID: string, targetID: string) => {
    OWNED_SUFFIXES.forEach((suffix) =>
      perViewStores.forEach((store) =>
        store.copyView(sourceID + suffix, targetID + suffix)
      )
    );
  };

  // Window/level follows each image across views, so a new view starts with
  // every image's, not just the one it shows.
  const inheritWindowing = (sources: ViewInfo[], target: ViewInfo) => {
    if (!sharesSourceWindowing(target)) return;
    sources
      .filter(sharesSourceWindowing)
      .forEach((source) => windowingStore.copyView(source.id, target.id));
  };

  return {
    removeView,
    copyView,
    inheritWindowing,
    removeData,
    serialize,
    deserialize,
    deserializeAll,
  };
});
