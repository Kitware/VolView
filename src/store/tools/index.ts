import { Manifest, StateFile } from '@/src/io/state-file/schema';
import type { SegmentResolver } from '@/src/segmentation/segments';
import { Maybe } from '@/src/types';
import type { AnnotationToolStore } from '@/src/store/tools/useAnnotationTool';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { useCropStore } from './crop';
import { useCrosshairsToolStore } from './crosshairs';
import { usePaintToolStore } from './paint';
import { useRulerStore } from './rulers';
import { useRectangleStore } from './rectangles';
import { AnnotationToolType, IToolStore, Tools } from './types';
import { usePolygonStore } from './polygons';
import { useToolSelectionStore } from './toolSelection';
import { useViewStore } from '@/src/store/views';
import { useCurrentImage } from '@/src/composables/useCurrentImage';
import { getEnFaceUnavailableReason } from '@/src/enface/availability';
import { labelmapUnavailableReason } from '@/src/segmentation/availability';
import { windowingUnavailableReason } from '@/src/store/view-configs/windowing';
import {
  EffectiveView,
  getEffectiveView,
} from '@/src/core/views/effectiveView';

type ViewToolRule = {
  unavailable: ReadonlySet<Tools>;
  reason: string;
};

/**
 * The tools each kind of view cannot use, keyed by effective view kind. A
 * selected tool stays selected when focus moves to a view that refuses it,
 * shown disabled there, since focus moves often.
 */
const VIEW_TOOL_RULES: Partial<Record<EffectiveView['kind'], ViewToolRule>> = {
  cine: {
    unavailable: new Set([Tools.Paint, Tools.Crop, Tools.Crosshairs]),
    reason: 'This tool is unavailable for a cine clip.',
  },
  enface: {
    unavailable: new Set([Tools.Crop]),
    reason:
      'This tool is unavailable on an En face projection. Switch to a slice view to use it.',
  },
  oblique: {
    unavailable: new Set([
      Tools.Paint,
      Tools.Crop,
      Tools.Crosshairs,
      Tools.Rectangle,
      Tools.Polygon,
      Tools.Ruler,
    ]),
    reason: 'This tool is unavailable in an oblique view.',
  },
};

/** The rule refusing `tool` in the view, if any. */
function viewToolRule(tool: Tools, effective: EffectiveView | null) {
  // An empty En face slot offers the tools En face does.
  const kind =
    effective?.viewInfo.type === 'EnFace' ? 'enface' : effective?.kind;
  const rule = kind && VIEW_TOOL_RULES[kind];
  return rule && rule.unavailable.has(tool) ? rule : undefined;
}

export function isToolAllowedFor(tool: Tools, effective: EffectiveView | null) {
  return !viewToolRule(tool, effective);
}

export function getToolUnavailableReason(
  tool: Tools,
  effective: EffectiveView | null
) {
  const rule = viewToolRule(tool, effective);
  if (rule) return rule.reason;
  if (effective?.viewInfo.type !== 'EnFace' || tool === Tools.Select)
    return null;
  return getEnFaceUnavailableReason(effective.renderDataID);
}

const activeEffectiveView = () => getEffectiveView(useViewStore().activeView);

// TODO move these types out
export const AnnotationToolStoreMap: Record<
  AnnotationToolType,
  () => AnnotationToolStore
> = {
  [AnnotationToolType.Polygon]: usePolygonStore,
  [AnnotationToolType.Rectangle]: useRectangleStore,
  [AnnotationToolType.Ruler]: useRulerStore,
} as const;

export const ToolStoreMap: Record<Tools, Maybe<() => IToolStore>> = {
  [Tools.Pan]: null,
  [Tools.WindowLevel]: null,
  [Tools.Zoom]: null,
  [Tools.Select]: null,
  [Tools.Crop]: useCropStore,
  [Tools.Crosshairs]: useCrosshairsToolStore,
  [Tools.Paint]: usePaintToolStore,
  ...AnnotationToolStoreMap,
} as const;

export function useAnnotationToolStore(
  type: AnnotationToolType
): AnnotationToolStore {
  const useStore = AnnotationToolStoreMap[type];
  return useStore();
}

/**
 * Deletes every currently selected annotation, across all annotation types.
 *
 * removeTool() drops the tool from the selection as it goes, so iterate over a
 * snapshot rather than the live selection.
 */
export function removeSelectedTools() {
  const selectionStore = useToolSelectionStore();

  [...selectionStore.selection].forEach(({ id, type }) => {
    useAnnotationToolStore(type).removeTool(id);
  });

  // clears any entry whose tool was already gone
  selectionStore.clearSelection();
}

/**
 * Returns true if the tool is ready to be
 * activated. By default, a tool without a
 * store setup() will be activated.
 */
function setupTool(tool: Tools) {
  const useStore = ToolStoreMap[tool];
  const store = useStore?.();
  if (store?.activateTool) {
    return store.activateTool?.();
  }
  return true;
}

function teardownTool(tool: Tools) {
  const useStore = ToolStoreMap[tool];
  const store = useStore?.();
  if (store) {
    store.deactivateTool?.();
  }
}

export const useToolStore = defineStore('tool', () => {
  const currentTool = ref(Tools.WindowLevel);
  const toolBeforeTemporaryCrosshairs = ref<Tools>();
  const { currentImageID } = useCurrentImage('global');

  function setCurrentTool(tool: Tools) {
    if (getToolUnavailableReason(tool, activeEffectiveView())) return;
    applyToolSelection(tool);
  }

  function applyToolSelection(tool: Tools) {
    if (currentTool.value === tool) {
      return;
    }
    if (!setupTool(tool)) {
      return;
    }
    teardownTool(currentTool.value);
    currentTool.value = tool;
  }

  // Shared by the toolbar and the Paint hints, so no hint asks for a disabled tool.
  const paintUnavailableReason = computed(() => {
    if (!currentImageID.value) return 'Load an image to paint';
    return (
      labelmapUnavailableReason(currentImageID.value) ||
      (getToolUnavailableReason(Tools.Paint, activeEffectiveView()) ?? '')
    );
  });

  // Why the toolbar disables a tool in the active view, if it does.
  function toolUnavailableReason(tool: Tools) {
    if (tool === Tools.Paint) return paintUnavailableReason.value || undefined;
    const viewReason = getToolUnavailableReason(tool, activeEffectiveView());
    if (viewReason) return viewReason;
    if (tool === Tools.WindowLevel)
      return windowingUnavailableReason(currentImageID.value) || undefined;
    if (!currentImageID.value) return 'Load an image to use this tool.';
    return undefined;
  }

  function activateTemporaryCrosshairs() {
    if (toolBeforeTemporaryCrosshairs.value !== undefined) return;
    if (getToolUnavailableReason(Tools.Crosshairs, activeEffectiveView()))
      return;
    toolBeforeTemporaryCrosshairs.value = currentTool.value;
    setCurrentTool(Tools.Crosshairs);
    useCrosshairsToolStore().setDragging(true);
  }

  function deactivateTemporaryCrosshairs() {
    const previous = toolBeforeTemporaryCrosshairs.value;
    if (previous === undefined) return;
    toolBeforeTemporaryCrosshairs.value = undefined;
    useCrosshairsToolStore().setDragging(false);
    applyToolSelection(previous);
  }

  function serialize(state: StateFile) {
    const { tools } = state.manifest;
    if (!tools) return;

    Object.values(ToolStoreMap)
      .map((useStore) => useStore?.())
      .filter((store): store is IToolStore => !!store)
      .forEach((store) => {
        store.serialize?.(state);
      });

    tools.current = currentTool.value;
  }

  function deserialize(
    manifest: Manifest,
    resolveSegment: SegmentResolver,
    dataIDMap: Record<string, string>
  ) {
    Object.values(ToolStoreMap)
      .map((useStore) => useStore?.())
      .filter((store): store is IToolStore => !!store)
      .forEach((store) =>
        store.deserialize?.(manifest, dataIDMap, resolveSegment)
      );

    if (manifest.tools?.current) {
      currentTool.value = manifest.tools.current;
    }
  }

  return {
    currentTool,
    paintUnavailableReason,
    toolUnavailableReason,
    setCurrentTool,
    serialize,
    deserialize,
    activateTemporaryCrosshairs,
    deactivateTemporaryCrosshairs,
  };
});
