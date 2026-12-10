import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { defineComponent, h } from 'vue';
import {
  enableAutoUnmount,
  flushPromises,
  mount,
  type VueWrapper,
} from '@vue/test-utils';
import vtkImageData from '@kitware/vtk.js/Common/DataModel/ImageData';
import PatientStudyVolumeBrowser from '@/src/components/PatientStudyVolumeBrowser.vue';
import MessageCenter from '@/src/components/MessageCenter.vue';
import { datasetFromTags, instanceFor } from '@/tests/dicomDataset';
import { decodingWith, plannedUpdate } from '@/tests/dicomVolumeFixtures';
import {
  allocateVolume,
  type Volume,
} from '@/src/dicom/core/volume/allocateVolume';
import { createDicomRuntime } from '@/src/dicom/core/runtime/createDicomRuntime';
import { fromBlob } from '@/src/dicom/core/source/byteSource';
import type { DecodedPixels } from '@/src/dicom/core/pixels/pixelDecoder';
import DicomVolumeImage from '@/src/core/streaming/dicomVolumeImage';
import DicomCineImage from '@/src/core/cine/DicomCineImage';
import { offlineOnce } from '@/src/core/cine/__tests__/cineFixtures';
import { LoadedVtkImage } from '@/src/core/progressiveImage';
import { useDICOMStore } from '@/src/store/datasets-dicom';
import { useImageCacheStore } from '@/src/store/image-cache';
import { untilLoaded } from '@/src/composables/untilLoaded';
import { seatVolume } from '@/src/store/__tests__/datasetFixtures';
import { defer } from '@/src/utils';

enableAutoUnmount(afterEach);

const Slot = defineComponent({ template: '<div><slot /></div>' });
const stubs = {
  GroupableItem: {
    template: '<div><slot :active="false" :select="() => {}" /></div>',
  },
  PersistentOverlay: Slot,
  VImg: {
    props: ['src'],
    template:
      '<div><img v-if="src" :src="src" /><slot v-else name="placeholder" /><slot /></div>',
  },
  VProgressCircular: { template: '<div role="progressbar" />' },
  VContainer: Slot,
  VRow: Slot,
  VCol: Slot,
  VCard: Slot,
  VCardText: Slot,
  VCardTitle: Slot,
  VExpansionPanels: Slot,
  VExpansionPanel: Slot,
  VExpansionPanelTitle: Slot,
  VExpansionPanelText: Slot,
  VCheckbox: true,
  VBtn: Slot,
  VMenu: Slot,
  VList: Slot,
  VListItem: { template: '<button><slot /></button>' },
  VIcon: true,
  VTooltip: true,
  VSpacer: true,
};

function mountBrowser() {
  const dicom = useDICOMStore();
  const Host = defineComponent(() => () => {
    const volumeKeys = Object.keys(dicom.volumeInfo);
    return volumeKeys.length > 0
      ? h(PatientStudyVolumeBrowser, { volumeKeys })
      : h('p', 'No volumes');
  });
  return mount(Host, { global: { stubs } });
}

// The notification center lists what the browser reported to the user.
let notifications: VueWrapper;
const messageTitles = () =>
  notifications.findAll('.header > span').map((title) => title.text());

const decoded = (): DecodedPixels => ({
  size: [1, 1, 1],
  data: new Uint16Array([1]),
  components: 1,
});

const sliceInstance = (z = 0) =>
  instanceFor(
    datasetFromTags(
      Object.entries({
        '00080060': 'CT',
        '00080018': `1.2.3.${z}`,
        '00200032': `0\\0\\${z}`,
        '0008103E': 'Pending volume',
        '00200011': '1',
        '0020000D': '1.2.3.4',
        '0020000E': '1.2.3.5',
        '00100020': 'patient',
        '00200037': '1\\0\\0\\0\\1\\0',
        '00280010': '1',
        '00280011': '1',
        '00280030': '1\\1',
        '00280101': '16',
        '00280103': '0',
      })
    ),
    fromBlob(new Blob(['pixels']))
  );

// The thumbnail is read from the volume, so it waits on the volume's decode.
function importPendingThumbnail(
  encodeThumbnail = () => 'data:image/png;base64,current'
) {
  const decode = defer<DecodedPixels>();
  const started = defer<void>();
  const runtime = createDicomRuntime(
    decodingWith(() => {
      started.resolve();
      return decode.promise;
    })
  );
  const image = new DicomVolumeImage({ runtime, encodeThumbnail });
  const result = useDICOMStore().importInstances([sliceInstance()], {
    createImage: () => image,
  });
  onTestFinished(() => {
    decode.resolve(decoded());
    runtime.dispose();
  });
  return { id: Object.keys(result.volumes)[0], image, decode, started };
}

function expectCurrentThumbnail(wrapper: ReturnType<typeof mountBrowser>) {
  expect(wrapper.get('img').attributes('src')).toBe(
    'data:image/png;base64,current'
  );
  expect(wrapper.find('[role="progressbar"]').exists()).toBe(false);
  expect(messageTitles()).toEqual([]);
}

function cacheImage(id: string) {
  const image = new LoadedVtkImage(vtkImageData.newInstance(), id);
  useImageCacheStore().addProgressiveImage(image, { id });
  return image;
}

describe('volume browser thumbnail lifetime', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    notifications = mount(MessageCenter, { global: { stubs } });
  });

  afterEach(async () => {
    const cache = useImageCacheStore();
    [...cache.imageIds].forEach((id) => cache.removeImage(id));
    await flushPromises();
    vi.restoreAllMocks();
  });

  it('shows a decoded thumbnail', async () => {
    const { started, decode } = importPendingThumbnail();
    const wrapper = mountBrowser();
    await started.promise;
    expect(wrapper.find('[role="progressbar"]').exists()).toBe(true);

    decode.resolve(decoded());
    await flushPromises();

    expectCurrentThumbnail(wrapper);
  });

  it('shows the modality when no thumbnail is available', async () => {
    seatVolume('empty', { Modality: 'MR' });
    cacheImage('empty');
    const wrapper = mountBrowser();
    await flushPromises();

    expect(wrapper.get('.thumbnail-container').text()).toContain('MR');
    expect(wrapper.find('[role="progressbar"]').exists()).toBe(false);
    expect(messageTitles()).toEqual([]);
  });

  it('reports a failed decode once, as a load error, and shows the modality', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { started, decode } = importPendingThumbnail();
    const wrapper = mountBrowser();
    await started.promise;

    decode.reject(new Error('Decoder failed'));
    await flushPromises();

    expect(wrapper.get('.thumbnail-container').text()).toContain('CT');
    expect(wrapper.find('[role="progressbar"]').exists()).toBe(false);
    expect(messageTitles()).toEqual(['Error loading Pending volume']);
  });

  it.each([false, true])(
    'keeps Delete quiet during decoding when another volume remains: %s',
    async (keepBrowser) => {
      const { started, decode } = importPendingThumbnail();
      if (keepBrowser) {
        seatVolume('remaining');
        cacheImage('remaining');
      }
      const wrapper = mountBrowser();
      await started.promise;

      const card = wrapper
        .findAll('.volume-card')
        .find((item) => item.text().includes('Pending volume'))!;
      const deleteButton = card
        .findAll('button')
        .find((button) => button.text() === 'Delete')!;
      await deleteButton.trigger('click');
      await flushPromises();

      expect(wrapper.text()).not.toContain('Pending volume');
      expect(wrapper.findComponent(PatientStudyVolumeBrowser).exists()).toBe(
        keepBrowser
      );
      expect(messageTitles()).toEqual([]);

      decode.resolve(decoded());
      await flushPromises();
      expect(wrapper.find('img').exists()).toBe(false);
      expect(messageTitles()).toEqual([]);
    }
  );

  it('settles a thumbnail after a growth is undone while it decodes', async () => {
    const { id, image, started, decode } = importPendingThumbnail();
    const wrapper = mountBrowser();
    await started.promise;

    const original = image.getVolume()!;
    const volumeOf = (members: Volume['members'], previous?: Volume) =>
      allocateVolume(plannedUpdate([...members]), previous);
    const grown = volumeOf([...original.members, sliceInstance(1)]);
    image.setVolume(grown);
    image.setVolume(volumeOf(original.members, grown));
    image.startLoad();
    decode.resolve(decoded());
    // The restarted load reads its bytes again before it decodes.
    await untilLoaded(id);
    await flushPromises();

    expectCurrentThumbnail(wrapper);
  });

  it('reports no thumbnail failure after the browser unmounts', async () => {
    seatVolume('volume');
    const image = cacheImage('volume');
    const pending = defer<string | undefined>();
    vi.spyOn(image, 'getThumbnail').mockReturnValue(pending.promise);
    const wrapper = mountBrowser();
    await flushPromises();

    wrapper.unmount();
    pending.reject(new Error('Late thumbnail failure'));
    await flushPromises();

    expect(messageTitles()).toEqual([]);
  });

  it.each(['success', 'empty', 'failure'])(
    'keeps the replacement image thumbnail after a late %s',
    async (outcome) => {
      seatVolume('volume');
      const image = cacheImage('volume');
      const pending = defer<string | undefined>();
      vi.spyOn(image, 'getThumbnail')
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValue('data:image/png;base64,replacement');
      const wrapper = mountBrowser();

      useImageCacheStore().removeImage('volume');
      vi.spyOn(cacheImage('volume'), 'getThumbnail').mockResolvedValue(
        'data:image/png;base64,replacement'
      );
      await flushPromises();
      expect(wrapper.get('img').attributes('src')).toBe(
        'data:image/png;base64,replacement'
      );

      if (outcome === 'failure') {
        pending.reject(new Error('Obsolete thumbnail failed'));
      } else {
        pending.resolve(
          outcome === 'empty' ? undefined : 'data:image/png;base64,obsolete'
        );
      }
      await flushPromises();
      expect(wrapper.get('img').attributes('src')).toBe(
        'data:image/png;base64,replacement'
      );
      expect(messageTitles()).toEqual([]);
    }
  );

  it('shows a clip thumbnail once playback reads the frame that first failed', async () => {
    seatVolume('clip', { kind: 'cine', Modality: 'US' });
    const clip = new DicomCineImage(offlineOnce(), {
      encodeThumbnail: () => 'data:image/png;base64,clip',
    });
    useImageCacheStore().addProgressiveImage(clip, { id: 'clip' });
    const wrapper = mountBrowser();
    await flushPromises();
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.get('.thumbnail-container').text()).toContain('US');

    await clip.getFrame(0);
    await flushPromises();

    expect(wrapper.get('img').attributes('src')).toBe(
      'data:image/png;base64,clip'
    );
  });

  it('refreshes a settled thumbnail when the image content is replaced', async () => {
    let encoded = 0;
    const { id, image, decode } = importPendingThumbnail(() => {
      encoded += 1;
      return `data:image/png;base64,${encoded}`;
    });
    const wrapper = mountBrowser();
    decode.resolve(decoded());
    await untilLoaded(id);
    await flushPromises();
    expect(wrapper.get('img').attributes('src')).toBe(
      'data:image/png;base64,1'
    );

    const original = image.getVolume()!;
    image.setVolume(
      allocateVolume(
        plannedUpdate([...original.members, sliceInstance(1)]),
        original
      )
    );
    image.startLoad();
    await untilLoaded(id);
    await flushPromises();

    expect(wrapper.get('img').attributes('src')).toBe(
      'data:image/png;base64,2'
    );
    expect(wrapper.find('[role="progressbar"]').exists()).toBe(false);
  });
});
