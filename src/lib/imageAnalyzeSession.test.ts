import { SESSION_TTL_MS } from '@/src/shared/gemini/constants';

import { secureDelete, secureGet, secureSet } from '@/src/lib/secureStore';

import {
  clearImageAnalyzeSession,
  flushImageAnalyzeSessionStore,
  forgetImageAnalyzeSessionMemoryForTests,
  hydrateImageAnalyzeSession,
  IMAGE_ANALYZE_SESSION_KEY,
  isImageSessionKept,
  isImageSessionResumable,
  putImageAnalyzeSession,
  readImageAnalyzeSession,
  resetImageAnalyzeSessionMemoryForTests,
  type ImageAnalyzeSession,
} from './imageAnalyzeSession';

jest.mock('@/src/lib/secureStore', () => ({
  secureGet: jest.fn(async () => null),
  secureSet: jest.fn(async () => undefined),
  secureDelete: jest.fn(async () => undefined),
}));

const secureGetMock = jest.mocked(secureGet);
const secureSetMock = jest.mocked(secureSet);
const secureDeleteMock = jest.mocked(secureDelete);
const store = new Map<string, string>();

const SECRET = 'ZZIMAGEBYTESZZ';

function session(overrides: Partial<ImageAnalyzeSession> = {}): ImageAnalyzeSession {
  return {
    handle: 'aaa.bbb.ccc',
    issuedAtIso: new Date().toISOString(),
    role: 'primary',
    modelId: '',
    pageCount: 2,
    fallbackUsed: false,
    status: 'in_progress',
    ...overrides,
  };
}

describe('image analyze session', () => {
  beforeEach(() => {
    store.clear();
    resetImageAnalyzeSessionMemoryForTests();
    secureGetMock.mockImplementation(async (key: string) => store.get(key) ?? null);
    secureSetMock.mockImplementation(async (key: string, value: string) => {
      store.set(key, value);
    });
    secureDeleteMock.mockImplementation(async (key: string) => {
      store.delete(key);
    });
  });

  it('persists text fields only and resumes inside 24 hours', async () => {
    const sneaky = session({
      recipes: [
        {
          title: '肉じゃが',
          servingsText: null,
          servings: null,
          ingredients: [{ name: '牛肉', amountText: null, group: null, note: null, imageIndex: 0 }],
          steps: [{ heading: null, text: '煮る', imageIndex: 0 }],
          uncertain: [],
        },
      ],
    }) as ImageAnalyzeSession & { data?: string };
    sneaky.data = SECRET;
    putImageAnalyzeSession(sneaky);
    await flushImageAnalyzeSessionStore();
    const raw = store.get(IMAGE_ANALYZE_SESSION_KEY) ?? '';
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain('base64');
    expect(JSON.parse(raw)).not.toHaveProperty('data');
    forgetImageAnalyzeSessionMemoryForTests();
    const restored = await hydrateImageAnalyzeSession(Date.now());
    expect(restored?.handle).toBe('aaa.bbb.ccc');
    expect(restored?.recipes?.[0]?.title).toBe('肉じゃが');
    expect(isImageSessionResumable(restored!, Date.now())).toBe(true);
  });

  it('drops an expired or future session and keeps a completed result without polling it', async () => {
    const fresh = session();
    const issued = Date.parse(fresh.issuedAtIso);
    expect(isImageSessionKept(fresh, issued + SESSION_TTL_MS)).toBe(true);
    expect(isImageSessionKept(fresh, issued + SESSION_TTL_MS + 1)).toBe(false);
    expect(isImageSessionKept(session({ issuedAtIso: new Date(Date.now() + 5_000).toISOString() }), Date.now())).toBe(
      false,
    );

    const completed = session({
      status: 'completed',
      recipes: [],
      modelId: 'magazine-model-id',
    });
    const now = Date.now();
    expect(isImageSessionResumable(completed, now)).toBe(false);
    expect(isImageSessionKept(completed, now)).toBe(true);
    putImageAnalyzeSession(completed);
    await flushImageAnalyzeSessionStore();
    forgetImageAnalyzeSessionMemoryForTests();
    const restored = await hydrateImageAnalyzeSession(Date.now());
    expect(restored?.status).toBe('completed');
    expect(restored?.recipes).toEqual([]);

    clearImageAnalyzeSession();
    await flushImageAnalyzeSessionStore();
    expect(readImageAnalyzeSession()).toBeNull();
    expect(store.has(IMAGE_ANALYZE_SESSION_KEY)).toBe(false);
  });
});
