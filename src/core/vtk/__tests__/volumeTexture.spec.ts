import { describe, expect, it, vi } from 'vitest';
import vtkDataArray from '@kitware/vtk.js/Common/Core/DataArray';
import vtkOpenGLTexture from '@kitware/vtk.js/Rendering/OpenGL/Texture';
import { Filter } from '@kitware/vtk.js/Rendering/OpenGL/Texture/Constants';

const [WIDTH, HEIGHT, DEPTH] = [2, 2, 4];

/**
 * A WebGL2 context that records calls, with no linear filtering of 32 bit
 * floats, so the texture picks half floats for a range they hold exactly.
 */
function fakeContext() {
  const constants = new Map<string, number>();
  let handles = 0;
  const calls = new Map<string, ReturnType<typeof vi.fn>>();
  const call = (name: string) => {
    if (!calls.has(name)) calls.set(name, vi.fn());
    return calls.get(name)!;
  };
  const context = new Proxy(
    {},
    {
      get(_, name: string) {
        if (name === 'createTexture')
          return call(name).mockImplementation(() => ++handles);
        if (name === 'getExtension') return () => null;
        if (/^[A-Z0-9_]+$/.test(name)) {
          if (!constants.has(name))
            constants.set(name, 0x9000 + constants.size);
          return constants.get(name);
        }
        return call(name);
      },
    }
  ) as Record<string, any>;
  return { context, call };
}

function renderWindowFor(context: Record<string, any>) {
  return {
    getContext: () => context,
    activateTexture: () => {},
    deactivateTexture: () => {},
    isDeleted: () => false,
    getGLInformations: () => ({ RENDERER: { value: 'test' } }),
    getDefaultTextureInternalFormat: (
      _type: number,
      _components: number,
      _norm16: unknown,
      halfFloat: boolean
    ) => (halfFloat ? context.R16F : context.R32F),
    getDefaultTextureByteSize: () => 4,
  };
}

/** A texture over a zeroed volume whose range is [0, max]. */
function textureWith(max: number, { linear = false } = {}) {
  const { context, call } = fakeContext();
  const texture = vtkOpenGLTexture.newInstance();
  texture.setOpenGLRenderWindow(renderWindowFor(context) as any);
  if (linear) {
    texture.setMinificationFilter(Filter.LINEAR);
    texture.setMagnificationFilter(Filter.LINEAR);
  }
  const scalars = vtkDataArray.newInstance({
    values: new Uint16Array(WIDTH * HEIGHT * DEPTH),
  });
  scalars.setRange({ min: 0, max }, 0);
  const build = (updatedExtents: number[][] = []) =>
    texture.create3DFilterableFromDataArray({
      width: WIDTH,
      height: HEIGHT,
      depth: DEPTH,
      dataArray: scalars,
      updatedExtents,
    } as any);
  return { context, call, texture, scalars, build };
}

describe('patched vtk.js volume texture', () => {
  it('reallocates its immutable storage when a widened range changes the format', () => {
    const { context, call, texture, scalars, build } = textureWith(255, {
      linear: true,
    });
    build();
    const first = texture.getHandle();
    expect(call('texStorage3D')).toHaveBeenLastCalledWith(
      context.TEXTURE_3D,
      1,
      context.R16F,
      WIDTH,
      HEIGHT,
      DEPTH
    );

    // Half floats cannot hold this range, so the slice needs full floats.
    scalars.getData().fill(30000, 0, WIDTH * HEIGHT);
    scalars.setRange({ min: 0, max: 30000 }, 0);
    build([[0, WIDTH - 1, 0, HEIGHT - 1, 0, 0]]);

    expect(call('deleteTexture')).toHaveBeenCalledWith(first);
    expect(texture.getHandle()).not.toBe(first);
    expect(call('texStorage3D')).toHaveBeenLastCalledWith(
      context.TEXTURE_3D,
      1,
      context.R32F,
      WIDTH,
      HEIGHT,
      DEPTH
    );
    // The new storage takes the whole volume, not only the updated slice.
    expect(call('texSubImage3D').mock.lastCall!.slice(2, 8)).toEqual([
      0,
      0,
      0,
      WIDTH,
      HEIGHT,
      DEPTH,
    ]);
  });

  it('keeps its storage when an update leaves the format alone', () => {
    const { call, build } = textureWith(30000);
    build();
    build([[0, WIDTH - 1, 0, HEIGHT - 1, 1, 1]]);

    expect(call('texStorage3D')).toHaveBeenCalledTimes(1);
    expect(call('deleteTexture')).not.toHaveBeenCalled();
    expect(call('texSubImage3D').mock.lastCall!.slice(2, 8)).toEqual([
      0,
      0,
      1,
      WIDTH,
      HEIGHT,
      1,
    ]);
  });
});
