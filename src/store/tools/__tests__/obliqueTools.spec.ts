import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { createApp, nextTick } from 'vue';
import vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import vtkDataArray from '@kitware/vtk.js/Common/Core/DataArray';
import { CorePiniaProviderPlugin } from '@/src/core/provider';
import {
  getToolUnavailableReason,
  isToolAllowedFor,
  useToolStore,
} from '@/src/store/tools';
import { Tools } from '@/src/store/tools/types';
import { getEffectiveView } from '@/src/core/views/effectiveView';
import { useViewStore } from '@/src/store/views';
import { useImageCacheStore } from '@/src/store/image-cache';
import { cleanupCachedImages } from '@/tests/unit/imageCacheCleanup';

const OBLIQUE_REASON = 'This tool is unavailable in an oblique view.';
const unavailable = [
  Tools.Paint,
  Tools.Crop,
  Tools.Crosshairs,
  Tools.Rectangle,
  Tools.Polygon,
  Tools.Ruler,
];

beforeEach(() => {
  const pinia = createPinia().use(CorePiniaProviderPlugin());
  createApp({}).use(pinia);
  setActivePinia(pinia);
});
afterEach(() => cleanupCachedImages([]));

/** Shows a volume in every view and makes the first one Oblique. */
function showObliqueVolume() {
  const image = vtkImageData.newInstance();
  image.setDimensions(2, 2, 2);
  image
    .getPointData()
    .setScalars(vtkDataArray.newInstance({ values: new Uint8Array(8) }));
  const dataID = useImageCacheStore().addVTKImageData(image, 'Volume', {
    id: 'volume',
  });
  const views = useViewStore();
  views.setDataForAllViews(dataID);
  const [first, second] = views.layoutViews;
  views.replaceView(first.id, {
    name: 'Oblique',
    type: 'Oblique',
    dataID,
    options: {},
  });
  return { oblique: views.layoutViews[0].id, slice: second.id };
}

/** Shows the oblique volume and gives the oblique view focus. */
async function focusObliqueVolume() {
  const { oblique, slice } = showObliqueVolume();
  const tools = useToolStore();
  useViewStore().setActiveView(oblique);
  await nextTick();
  return { oblique, slice, tools };
}

describe('tools in an oblique view', () => {
  it.each(unavailable)('refuses the %s shortcut', async (tool) => {
    const { oblique, tools } = await focusObliqueVolume();
    tools.setCurrentTool(Tools.Pan);

    expect(isToolAllowedFor(tool, getEffectiveView(oblique))).toBe(false);
    expect(getToolUnavailableReason(tool, getEffectiveView(oblique))).toBe(
      OBLIQUE_REASON
    );
    tools.setCurrentTool(tool);
    expect(tools.currentTool).toBe(Tools.Pan);
  });

  it('allows the viewing tools', async () => {
    const { tools } = await focusObliqueVolume();
    for (const tool of [Tools.Pan, Tools.Zoom, Tools.WindowLevel]) {
      tools.setCurrentTool(tool);
      expect(tools.currentTool).toBe(tool);
    }
  });

  it('declines held crosshairs and says why Paint is unavailable', async () => {
    const { tools } = await focusObliqueVolume();

    tools.activateTemporaryCrosshairs();
    expect(tools.currentTool).toBe(Tools.WindowLevel);
    tools.deactivateTemporaryCrosshairs();
    expect(tools.currentTool).toBe(Tools.WindowLevel);
    expect(tools.paintUnavailableReason).toBe(OBLIQUE_REASON);
  });

  it('keeps a tool chosen in a slice view selected while the oblique view has focus', async () => {
    const { oblique, slice } = showObliqueVolume();
    const views = useViewStore();
    const tools = useToolStore();
    views.setActiveView(slice);
    await nextTick();
    tools.setCurrentTool(Tools.Ruler);
    expect(tools.currentTool).toBe(Tools.Ruler);

    views.setActiveView(oblique);
    await nextTick();
    expect(tools.currentTool).toBe(Tools.Ruler);

    views.setActiveView(slice);
    await nextTick();
    expect(tools.currentTool).toBe(Tools.Ruler);
  });
});
