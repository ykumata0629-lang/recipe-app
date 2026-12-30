import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';

import {
  clearGeminiImageConsent,
  clearGeminiVideoConsent,
  consentChoiceAfter,
  getGeminiImageConsent,
  getGeminiVideoConsent,
  getYoutubeConsent,
  setGeminiVideoConsent,
  setYoutubeConsent,
} from '@/src/db';
import { requestExtraction } from '@/src/lib/extractorClient';
import { requestVideoPlan, requestVideoStart, requestVideoStatus } from '@/src/lib/videoAnalyzeClient';
import { resetRequestBudgetForTests } from '@/src/lib/videoAnalyzeFlow';
import { resetVideoAnalysisRunForTests, startVideoAnalysis } from '@/src/lib/videoAnalyzeRun';
import {
  clearVideoAnalyzeSession,
  flushVideoAnalyzeSessionStore,
  putVideoAnalyzeSession,
} from '@/src/lib/videoAnalyzeSession';

import ImportScreen, { resetImportVideoConsentIntentForTests } from '../../app/recipe/import';

const URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
const VIDEO_B = 'https://www.youtube.com/watch?v=abcdefghijk';
const VIDEO_REVOKE = '動画の解析の同意を取り消す（次回、もう一度確認します）';
const PHOTO_REVOKE = '写真の解析の同意を取り消す（次回、もう一度確認します）';

const consent = {
  youtube: null as 'granted' | 'declined' | null,
  image: null as 'granted' | 'declined' | null,
  video: null as 'granted' | 'declined' | null,
};

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({}),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));

jest.mock('@/src/db', () => ({
  clearGeminiImageConsent: jest.fn(async () => undefined),
  clearGeminiVideoConsent: jest.fn(async () => undefined),
  clearYoutubeConsent: jest.fn(async () => undefined),
  consentChoiceAfter: jest.fn(),
  getExtractorToken: jest.fn(async () => 'device-token'),
  getGeminiImageConsent: jest.fn(async () => null),
  getGeminiVideoConsent: jest.fn(async () => null),
  getRecipe: jest.fn(async () => null),
  getYoutubeConsent: jest.fn(async () => null),
  setExtractorToken: jest.fn(async () => undefined),
  setGeminiImageConsent: jest.fn(async () => undefined),
  setGeminiVideoConsent: jest.fn(async () => undefined),
  setYoutubeConsent: jest.fn(async () => undefined),
}));

jest.mock('@/src/lib/videoAnalyzeClient', () => ({
  requestVideoPlan: jest.fn(),
  requestVideoStart: jest.fn(),
  requestVideoStatus: jest.fn(),
}));

jest.mock('@/src/lib/extractorClient', () => ({
  requestExtraction: jest.fn(),
}));

jest.mock('@/src/lib/videoAnalyzeRun', () => {
  const actual = jest.requireActual<typeof import('@/src/lib/videoAnalyzeRun')>('@/src/lib/videoAnalyzeRun');
  return {
    ...actual,
    startVideoAnalysis: jest.fn(async () => ({ type: 'failed' as const, message: '止めた', canResume: false })),
  };
});

jest.mock('@/src/lib/secureStore', () => {
  const saved = new Map<string, string>();
  return {
    secureGet: jest.fn(async (key: string) => saved.get(key) ?? null),
    secureSet: jest.fn(async (key: string, value: string) => {
      saved.set(key, value);
    }),
    secureDelete: jest.fn(async (key: string) => {
      saved.delete(key);
    }),
  };
});

const planMock = jest.mocked(requestVideoPlan);
const startClientMock = jest.mocked(requestVideoStart);
const statusMock = jest.mocked(requestVideoStatus);
const extractMock = jest.mocked(requestExtraction);
const analysisMock = jest.mocked(startVideoAnalysis);

const choice = jest.requireActual<typeof import('@/src/shared/youtube/consent')>(
  '@/src/shared/youtube/consent',
).consentChoiceAfter;

function extractionResult(title: string) {
  return {
    ok: true as const,
    drafts: [
      {
        title,
        description: '概要欄の文章',
        servings: 2,
        sourceUrl: URL,
        totalMinutes: 10,
        ingredients: [{ name: '秘密の粉', quantity: 1, unit: 'g', note: null, raw: '秘密の粉 1g' }],
        steps: [{ text: '混ぜる' }],
        provenance: null,
      },
    ],
  };
}

function planResult() {
  return {
    ok: true as const,
    videoId: 'dQw4w9WgXcQ',
    durationSec: 30,
    clips: [{ start: 0, end: 30 }],
  };
}

function dismissVisibleConsent(root: { unstable_fiber?: unknown } | null): void {
  const seen = new Set<unknown>();
  const walk = (fiber: unknown): boolean => {
    if (!fiber || typeof fiber !== 'object' || seen.has(fiber)) return false;
    seen.add(fiber);
    const node = fiber as {
      memoizedProps?: { visible?: boolean; onDismiss?: () => void; onGrant?: () => void };
      child?: unknown;
      sibling?: unknown;
    };
    const props = node.memoizedProps;
    if (props?.visible === true && typeof props.onDismiss === 'function' && typeof props.onGrant === 'function') {
      props.onDismiss();
      return true;
    }
    return walk(node.child) || walk(node.sibling);
  };
  if (!walk(root?.unstable_fiber)) throw new Error('visible consent modal was not found');
}

async function openImport(url = URL) {
  const view = await render(<ImportScreen />);
  if (url) {
    await fireEvent.changeText(screen.getByPlaceholderText('https://...'), url);
  }
  return view;
}

function youtubeProvenance(videoId: string) {
  return {
    origin: 'youtube_data_api' as const,
    videoId,
    channelTitle: '架空チャンネル',
    fetchedAt: '2026-05-01T00:00:00.000Z',
    expiresAt: '2026-06-01T00:00:00.000Z',
    attributionText: 'YouTube提供のデータ' as const,
  };
}

function heldDraftResult(sourceUrl: string) {
  return {
    ok: true as const,
    drafts: [
      {
        title: '  星空シチュー  ',
        description: '概要欄の文章',
        servings: 2,
        sourceUrl,
        totalMinutes: 10,
        ingredients: [{ name: '秘密の粉', quantity: 1, unit: 'g', note: null, raw: '秘密の粉 1g' }],
        steps: [{ text: '混ぜる' }],
        provenance: youtubeProvenance('dQw4w9WgXcQ'),
      },
    ],
  };
}

function otherVideoTitle(pageUrl: string) {
  return {
    ok: true as const,
    drafts: [
      {
        title: '別の煮物',
        description: null,
        servings: null,
        sourceUrl: pageUrl,
        totalMinutes: null,
        ingredients: [] as { name: string; quantity: number | null; unit: string | null; note: string | null; raw: string }[],
        steps: [] as { text: string }[],
        provenance: null,
      },
    ],
  };
}

describe('import video gemini consent', () => {
  beforeEach(async () => {
    resetImportVideoConsentIntentForTests();
    consent.youtube = 'granted';
    consent.image = null;
    consent.video = null;
    jest.mocked(getYoutubeConsent).mockImplementation(async () => consent.youtube);
    jest.mocked(setYoutubeConsent).mockImplementation(async (value) => {
      consent.youtube = value;
    });
    jest.mocked(getGeminiImageConsent).mockImplementation(async () => consent.image);
    jest.mocked(clearGeminiImageConsent).mockImplementation(async () => {
      consent.image = null;
    });
    jest.mocked(getGeminiVideoConsent).mockImplementation(async () => consent.video);
    jest.mocked(setGeminiVideoConsent).mockImplementation(async (value) => {
      consent.video = value;
    });
    jest.mocked(clearGeminiVideoConsent).mockImplementation(async () => {
      consent.video = null;
    });
    jest.mocked(consentChoiceAfter).mockImplementation(choice);
    planMock.mockReset();
    planMock.mockResolvedValue(planResult());
    startClientMock.mockReset();
    statusMock.mockReset();
    extractMock.mockReset();
    extractMock.mockResolvedValue(extractionResult('  星空シチュー  '));
    analysisMock.mockClear();
    analysisMock.mockResolvedValue({ type: 'failed', message: '止めた', canResume: false });
    resetVideoAnalysisRunForTests();
    resetRequestBudgetForTests();
    clearVideoAnalyzeSession();
    await flushVideoAnalyzeSessionStore();
    jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    resetImportVideoConsentIntentForTests();
    await cleanup();
    resetVideoAnalysisRunForTests();
    clearVideoAnalyzeSession();
    await flushVideoAnalyzeSessionStore();
    jest.restoreAllMocks();
  });

  it('asks the first time and does not send plan, start, or title extraction before grant', async () => {
    const view = await openImport();
    expect(screen.getByText('Gemini の動画解析を使います。初めてのときと、同意を取り消したあとに、無料枠の確認を表示します。')).toBeTruthy();
    expect(screen.queryByText(VIDEO_REVOKE)).toBeNull();
    await fireEvent.press(screen.getByText('動画を解析する'));
    expect(await screen.findByText('動画の解析について')).toBeTruthy();
    expect(planMock).not.toHaveBeenCalled();
    expect(analysisMock).not.toHaveBeenCalled();
    expect(extractMock).not.toHaveBeenCalled();
    expect(startClientMock).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByText('同意しない'));
    expect(setGeminiVideoConsent).not.toHaveBeenCalled();
    expect(planMock).not.toHaveBeenCalled();
    expect(analysisMock).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByText('動画を解析する'));
    expect(await screen.findByText('動画の解析について')).toBeTruthy();
    dismissVisibleConsent(view.root);
    expect(setGeminiVideoConsent).not.toHaveBeenCalled();
    expect(planMock).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByText('動画を解析する'));
    await fireEvent.press(await screen.findByText('同意して解析'));
    await waitFor(() => expect(planMock).toHaveBeenCalledTimes(1));
    expect(setGeminiVideoConsent).toHaveBeenCalledWith('granted');
    expect(planMock).toHaveBeenCalledWith(
      expect.objectContaining({ url: URL, youtubeConsent: true, geminiConsent: true, token: 'device-token' }),
    );
    expect(extractMock).toHaveBeenCalledWith(
      URL,
      expect.objectContaining({ youtubeConsent: true, token: 'device-token' }),
    );
    expect(analysisMock).toHaveBeenCalledTimes(1);
    const input = analysisMock.mock.calls[0]?.[0];
    expect(input?.mode).toBe('fresh');
    expect(input?.session.description).toBeUndefined();
    expect(input?.session.title).toBeUndefined();
    expect(JSON.stringify(input?.session)).not.toContain('秘密の粉');
    expect(JSON.stringify(input?.session)).not.toContain('概要欄');
    await expect(input?.pendingTitle).resolves.toBe('星空シチュー');
    expect(startClientMock).not.toHaveBeenCalled();
  });

  it('does not ask again after video consent is granted, independent of photo consent', async () => {
    consent.image = 'granted';
    consent.video = null;
    await openImport();
    expect(await screen.findByText(PHOTO_REVOKE)).toBeTruthy();
    expect(screen.queryByText(VIDEO_REVOKE)).toBeNull();
    await fireEvent.press(screen.getByText('動画を解析する'));
    expect(await screen.findByText('動画の解析について')).toBeTruthy();
    expect(planMock).not.toHaveBeenCalled();
    await cleanup();

    consent.image = null;
    consent.video = 'granted';
    planMock.mockClear();
    analysisMock.mockClear();
    await openImport();
    expect(await screen.findByText(VIDEO_REVOKE)).toBeTruthy();
    expect(screen.queryByText(PHOTO_REVOKE)).toBeNull();
    await fireEvent.press(screen.getByText('動画を解析する'));
    await waitFor(() => expect(planMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('動画の解析について')).toBeNull();
    expect(analysisMock).toHaveBeenCalledTimes(1);
  });

  it('asks again after revoke and does not plan or start until the next grant', async () => {
    consent.video = 'granted';
    await openImport();
    await fireEvent.press(await screen.findByText(VIDEO_REVOKE));
    await waitFor(() => expect(screen.queryByText(VIDEO_REVOKE)).toBeNull());
    expect(clearGeminiVideoConsent).toHaveBeenCalled();
    await fireEvent.press(screen.getByText('動画を解析する'));
    expect(await screen.findByText('動画の解析について')).toBeTruthy();
    expect(planMock).not.toHaveBeenCalled();
    expect(analysisMock).not.toHaveBeenCalled();
    expect(extractMock).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByText('同意して解析'));
    await waitFor(() => expect(planMock).toHaveBeenCalledTimes(1));
    expect(analysisMock).toHaveBeenCalledTimes(1);
  });

  it('does not resume a stored analysis after revoke until the person agrees again', async () => {
    consent.video = null;
    putVideoAnalyzeSession({
      videoId: 'dQw4w9WgXcQ',
      sourceUrl: URL,
      title: '星空シチュー',
      createdAtIso: new Date().toISOString(),
      clips: [{ start: 0, end: 30, handle: 'screen-handle-not-logged', status: 'in_progress' }],
    });
    await openImport('');
    await fireEvent.press(await screen.findByText('中断した解析を続ける'));
    expect(await screen.findByText('動画の解析について')).toBeTruthy();
    expect(analysisMock).not.toHaveBeenCalled();
    expect(planMock).not.toHaveBeenCalled();
    expect(statusMock).not.toHaveBeenCalled();
    expect(startClientMock).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByText('同意して解析'));
    await waitFor(() => expect(analysisMock).toHaveBeenCalledTimes(1));
    expect(analysisMock.mock.calls[0]?.[0].mode).toBe('resume');
    expect(analysisMock.mock.calls[0]?.[0].title).toBe('星空シチュー');
    expect(analysisMock.mock.calls[0]?.[0].pendingTitle).toBeUndefined();
    expect(planMock).not.toHaveBeenCalled();
    expect(statusMock).not.toHaveBeenCalled();
  });

  it('still asks for YouTube consent first, then video consent, and sends nothing until both are granted', async () => {
    consent.youtube = null;
    await openImport();
    await fireEvent.press(screen.getByText('動画を解析する'));
    expect(await screen.findByText('YouTubeデータの取得')).toBeTruthy();
    expect(planMock).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByText('同意して取得'));
    expect(await screen.findByText('動画の解析について')).toBeTruthy();
    expect(planMock).not.toHaveBeenCalled();
    expect(extractMock).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByText('同意して解析'));
    await waitFor(() => expect(planMock).toHaveBeenCalledTimes(1));
  });

  it('keeps analyzing when the title fetch fails and does not copy the extraction body', async () => {
    consent.video = 'granted';
    extractMock.mockResolvedValue({ ok: false, code: 'timeout', message: '取得がタイムアウトしました' });
    await openImport();
    await fireEvent.press(screen.getByText('動画を解析する'));
    await waitFor(() => expect(analysisMock).toHaveBeenCalledTimes(1));
    const input = analysisMock.mock.calls[0]?.[0];
    expect(input?.session.description).toBeUndefined();
    expect(JSON.stringify(input?.session)).not.toContain('秘密の粉');
    await expect(input?.pendingTitle).resolves.toBeNull();
    expect(planMock).toHaveBeenCalledTimes(1);
  });

  it('does not plan, extract, start, or poll while revoke delete is still pending', async () => {
    let releaseDelete: () => void = () => undefined;
    const pendingDelete = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    jest.mocked(clearGeminiVideoConsent).mockImplementation(() => pendingDelete);
    consent.video = 'granted';
    putVideoAnalyzeSession({
      videoId: 'dQw4w9WgXcQ',
      sourceUrl: URL,
      title: '星空シチュー',
      createdAtIso: new Date().toISOString(),
      clips: [{ start: 0, end: 30, handle: 'screen-handle-not-logged', status: 'in_progress' }],
    });
    try {
      await openImport();
      await fireEvent.press(await screen.findByText(VIDEO_REVOKE));
      await waitFor(() => expect(screen.queryByText(VIDEO_REVOKE)).toBeNull());
      expect(consent.video).toBe('granted');
      expect(clearGeminiVideoConsent).toHaveBeenCalled();
      await fireEvent.press(screen.getByText('動画を解析する'));
      expect(await screen.findByText('動画の解析について')).toBeTruthy();
      expect(planMock).not.toHaveBeenCalled();
      expect(extractMock).not.toHaveBeenCalled();
      expect(analysisMock).not.toHaveBeenCalled();
      expect(startClientMock).not.toHaveBeenCalled();
      expect(statusMock).not.toHaveBeenCalled();
      await fireEvent.press(screen.getByText('同意しない'));
      await waitFor(() => expect(screen.queryByText('動画の解析について')).toBeNull());
      await fireEvent.press(screen.getByText('中断した解析を続ける'));
      expect(await screen.findByText('動画の解析について')).toBeTruthy();
      expect(planMock).not.toHaveBeenCalled();
      expect(extractMock).not.toHaveBeenCalled();
      expect(analysisMock).not.toHaveBeenCalled();
      expect(startClientMock).not.toHaveBeenCalled();
      expect(statusMock).not.toHaveBeenCalled();
    } finally {
      releaseDelete();
      await pendingDelete;
      await Promise.resolve();
    }
  });

  it('does not send when revoke delete fails and the stored row is still granted', async () => {
    jest.mocked(clearGeminiVideoConsent).mockImplementation(async () => {
      throw new Error('delete failed');
    });
    consent.video = 'granted';
    await openImport();
    await fireEvent.press(await screen.findByText(VIDEO_REVOKE));
    await waitFor(() => expect(screen.queryByText(VIDEO_REVOKE)).toBeNull());
    expect(consent.video).toBe('granted');
    await fireEvent.press(screen.getByText('動画を解析する'));
    expect(await screen.findByText('動画の解析について')).toBeTruthy();
    expect(planMock).not.toHaveBeenCalled();
    expect(extractMock).not.toHaveBeenCalled();
    expect(analysisMock).not.toHaveBeenCalled();
    expect(startClientMock).not.toHaveBeenCalled();
    expect(statusMock).not.toHaveBeenCalled();
  });

  it('does not reuse a held title or description from a different video', async () => {
    consent.video = 'granted';
    extractMock.mockImplementation(async (pageUrl: string) => {
      if (pageUrl === VIDEO_B) return otherVideoTitle(pageUrl);
      return heldDraftResult(URL);
    });
    await openImport();
    await fireEvent.press(screen.getByText('このURLを取り込む'));
    expect(await screen.findByText('概要欄だけで編集する')).toBeTruthy();
    expect(extractMock).toHaveBeenCalledTimes(1);
    await fireEvent.changeText(screen.getByPlaceholderText('https://...'), VIDEO_B);
    await fireEvent.press(screen.getByText('動画を解析する'));
    await waitFor(() => expect(analysisMock).toHaveBeenCalledTimes(1));
    expect(extractMock).toHaveBeenCalledTimes(2);
    expect(extractMock).toHaveBeenLastCalledWith(
      VIDEO_B,
      expect.objectContaining({ youtubeConsent: true, token: 'device-token' }),
    );
    const input = analysisMock.mock.calls[0]?.[0];
    expect(input?.title ?? null).toBeNull();
    expect(input?.session.title).toBeUndefined();
    expect(input?.session.description).toBeUndefined();
    expect(input?.session.sourceUrl).toBe(VIDEO_B);
    expect(JSON.stringify(input?.session)).not.toContain('星空シチュー');
    expect(JSON.stringify(input?.session)).not.toContain('秘密の粉');
    await expect(input?.pendingTitle).resolves.toBe('別の煮物');
  });

  it('leaves the title empty when the other video title cannot be fetched', async () => {
    consent.video = 'granted';
    extractMock.mockImplementation(async (pageUrl: string) => {
      if (pageUrl === VIDEO_B) return { ok: false as const, code: 'timeout', message: '取得がタイムアウトしました' };
      return heldDraftResult(URL);
    });
    await openImport();
    await fireEvent.press(screen.getByText('このURLを取り込む'));
    expect(await screen.findByText('概要欄だけで編集する')).toBeTruthy();
    await fireEvent.changeText(screen.getByPlaceholderText('https://...'), VIDEO_B);
    await fireEvent.press(screen.getByText('動画を解析する'));
    await waitFor(() => expect(analysisMock).toHaveBeenCalledTimes(1));
    const input = analysisMock.mock.calls[0]?.[0];
    expect(input?.session.title).toBeUndefined();
    expect(input?.session.description).toBeUndefined();
    expect(JSON.stringify(input?.session)).not.toContain('星空シチュー');
    expect(JSON.stringify(input?.session)).not.toContain('秘密の粉');
    await expect(input?.pendingTitle).resolves.toBeNull();
  });

  it('uses the held title and description only when the url is the same video', async () => {
    consent.video = 'granted';
    extractMock.mockResolvedValue(heldDraftResult(URL));
    await openImport();
    await fireEvent.press(screen.getByText('このURLを取り込む'));
    expect(await screen.findByText('概要欄だけで編集する')).toBeTruthy();
    extractMock.mockClear();
    await fireEvent.changeText(screen.getByPlaceholderText('https://...'), 'https://youtu.be/dQw4w9WgXcQ');
    await fireEvent.press(screen.getByText('動画を解析する'));
    await waitFor(() => expect(analysisMock).toHaveBeenCalledTimes(1));
    expect(extractMock).not.toHaveBeenCalled();
    const input = analysisMock.mock.calls[0]?.[0];
    expect(input?.title).toBe('星空シチュー');
    expect(input?.session.title).toBe('星空シチュー');
    expect(input?.pendingTitle).toBeUndefined();
    expect(JSON.stringify(input?.session.description)).toContain('秘密の粉');
    expect(planMock).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://youtu.be/dQw4w9WgXcQ' }));
  });

  it('does not apply a held title from another video when resuming', async () => {
    consent.video = 'granted';
    putVideoAnalyzeSession({
      videoId: 'abcdefghijk',
      sourceUrl: VIDEO_B,
      createdAtIso: new Date().toISOString(),
      clips: [{ start: 0, end: 30, handle: 'screen-handle-not-logged', status: 'in_progress' }],
    });
    extractMock.mockResolvedValue(heldDraftResult(URL));
    await openImport();
    await fireEvent.press(screen.getByText('このURLを取り込む'));
    expect(await screen.findByText('概要欄だけで編集する')).toBeTruthy();
    await fireEvent.press(screen.getByText('中断した解析を続ける'));
    await waitFor(() => expect(analysisMock).toHaveBeenCalledTimes(1));
    const input = analysisMock.mock.calls[0]?.[0];
    expect(input?.mode).toBe('resume');
    expect(input?.title ?? null).toBeNull();
    expect(input?.session.sourceUrl).toBe(VIDEO_B);
    expect(input?.session.description).toBeUndefined();
    expect(JSON.stringify(input?.session)).not.toContain('星空シチュー');
    expect(JSON.stringify(input?.session)).not.toContain('秘密の粉');
    expect(planMock).not.toHaveBeenCalled();
  });

  it('uses the held title when resuming the same video that has no stored title', async () => {
    consent.video = 'granted';
    putVideoAnalyzeSession({
      videoId: 'dQw4w9WgXcQ',
      sourceUrl: URL,
      createdAtIso: new Date().toISOString(),
      clips: [{ start: 0, end: 30, handle: 'screen-handle-not-logged', status: 'in_progress' }],
    });
    extractMock.mockResolvedValue(heldDraftResult(URL));
    await openImport();
    await fireEvent.press(screen.getByText('このURLを取り込む'));
    expect(await screen.findByText('概要欄だけで編集する')).toBeTruthy();
    await fireEvent.press(screen.getByText('中断した解析を続ける'));
    await waitFor(() => expect(analysisMock).toHaveBeenCalledTimes(1));
    expect(analysisMock.mock.calls[0]?.[0].mode).toBe('resume');
    expect(analysisMock.mock.calls[0]?.[0].title).toBe('星空シチュー');
    expect(planMock).not.toHaveBeenCalled();
  });
});
