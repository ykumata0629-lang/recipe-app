import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';

import { decodedBase64Bytes } from './budget';
import { expoPageManipulator, preparePageImages, type ManipulateFn } from './prepare';

jest.mock('expo-image-manipulator', () => ({
  manipulateAsync: jest.fn(),
  SaveFormat: { JPEG: 'jpeg' },
}));

function base64ForBytes(bytes: number): string {
  const groups = Math.floor(bytes / 3);
  const rem = bytes % 3;
  let out = 'A'.repeat(groups * 4);
  if (rem === 1) out += 'AA==';
  else if (rem === 2) out += 'AAA=';
  return out;
}

const manipulateMock = jest.mocked(manipulateAsync);

describe('preparePageImages', () => {
  beforeEach(() => {
    manipulateMock.mockReset();
  });

  it('retries a smaller long side when the first JPEG is over budget and deletes the earlier file', async () => {
    const seen: { actions: unknown; compress: number }[] = [];
    const manipulate: ManipulateFn = async (_uri, actions, options) => {
      seen.push({ actions, compress: options.compress });
      const bytes = options.compress === 0.8 ? 1_600_000 : 120;
      const resized = actions.length > 0;
      return {
        uri: `file:///tmp/${options.compress}${resized ? '-r' : '-b'}.jpg`,
        base64: base64ForBytes(bytes),
        width: resized ? 1600 : 4000,
        height: resized ? 800 : 2000,
      };
    };
    const deleted: string[] = [];
    const result = await preparePageImages([{ uri: 'file:///cache/page.heic', width: 4000, height: 2000 }], {
      manipulate,
      deleteFile: async (uri) => {
        deleted.push(uri);
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.images).toEqual([{ mimeType: 'image/jpeg', data: base64ForBytes(120) }]);
    expect(result.tempUris).toEqual(['file:///tmp/0.7-r.jpg']);
    expect(deleted).toEqual(['file:///tmp/0.8-b.jpg', 'file:///tmp/0.8-r.jpg']);
    expect(seen[0]).toEqual({ actions: [], compress: 0.8 });
    expect(seen[1]).toEqual({ actions: [{ resize: { width: 2000 } }], compress: 0.8 });
    expect(seen[2]).toEqual({ actions: [{ resize: { width: 1600 } }], compress: 0.7 });
    expect(decodedBase64Bytes(result.images[0]!.data)).toBe(120);
  });

  it('downscales from manipulator dimensions when the picker size is missing', async () => {
    const seen: unknown[] = [];
    const manipulate: ManipulateFn = async (_uri, actions, options) => {
      seen.push(actions);
      if (actions.length === 0) {
        return { uri: 'file:///tmp/baked.jpg', base64: base64ForBytes(1_600_000), width: 4000, height: 3000 };
      }
      return { uri: 'file:///tmp/small.jpg', base64: base64ForBytes(100), width: 2000, height: 1500 };
    };
    const result = await preparePageImages([{ uri: 'file:///cache/page.jpg', width: 0, height: 0 }], { manipulate });
    expect(result.ok).toBe(true);
    expect(seen[0]).toEqual([]);
    expect(seen[1]).toEqual([{ resize: { width: 2000 } }]);
  });

  it('resizes the long side after EXIF swaps the picker dimensions', async () => {
    const seen: unknown[] = [];
    const manipulate: ManipulateFn = async (_uri, actions) => {
      seen.push(actions);
      if (actions.length === 0) {
        return { uri: 'file:///tmp/baked.jpg', base64: base64ForBytes(1_600_000), width: 3024, height: 4032 };
      }
      return { uri: 'file:///tmp/small.jpg', base64: base64ForBytes(80), width: 1500, height: 2000 };
    };
    const result = await preparePageImages([{ uri: 'file:///cache/portrait.jpg', width: 4032, height: 3024 }], {
      manipulate,
    });
    expect(result.ok).toBe(true);
    expect(seen[0]).toEqual([]);
    expect(seen[1]).toEqual([{ resize: { height: 2000 } }]);
  });

  it('retries the next smaller step when a page throws', async () => {
    const seen: { actions: unknown; compress: number }[] = [];
    let calls = 0;
    const manipulate: ManipulateFn = async (_uri, actions, options) => {
      calls += 1;
      seen.push({ actions, compress: options.compress });
      if (calls === 1) throw new Error('manipulator failed');
      return { uri: 'file:///tmp/ok.jpg', base64: base64ForBytes(90), width: 800, height: 600 };
    };
    const result = await preparePageImages([{ uri: 'file:///cache/page.jpg', width: 0, height: 0 }], { manipulate });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.images[0]?.data).toBe(base64ForBytes(90));
    expect(seen[0]).toEqual({ actions: [], compress: 0.8 });
    expect(seen[1]).toEqual({ actions: [], compress: 0.7 });
    expect(seen).toHaveLength(2);
  });

  it('does not upscale a small page and reports over_budget after the last step', async () => {
    const manipulate: ManipulateFn = async (_uri, actions, options) => {
      expect(actions).toEqual([]);
      return { uri: `file:///tmp/${options.compress}.jpg`, base64: base64ForBytes(1_600_000) };
    };
    const deleted: string[] = [];
    const result = await preparePageImages([{ uri: 'file:///cache/small.jpg', width: 800, height: 600 }], {
      manipulate,
      deleteFile: async (uri) => {
        deleted.push(uri);
      },
    });
    expect(result).toEqual({ ok: false, code: 'over_budget' });
    expect(deleted).toEqual(['file:///tmp/0.8.jpg', 'file:///tmp/0.7.jpg', 'file:///tmp/0.6.jpg']);
  });

  it('asks the manipulator for a JPEG with base64', async () => {
    manipulateMock.mockResolvedValue({ uri: 'file:///tmp/out.jpg', base64: 'QQ==', width: 8, height: 8 });
    const manipulate = expoPageManipulator();
    await manipulate('file:///cache/in.heic', [{ resize: { width: 2000 } }], {
      compress: 0.8,
      format: 'jpeg',
      base64: true,
    });
    expect(manipulateMock).toHaveBeenCalledWith(
      'file:///cache/in.heic',
      [{ resize: { width: 2000 } }],
      { compress: 0.8, format: SaveFormat.JPEG, base64: true },
    );
  });
});
