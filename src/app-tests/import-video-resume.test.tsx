import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';

import { clearGeminiImageConsent, getExtractorToken, getGeminiImageConsent, getYoutubeConsent } from '@/src/db';
import { secureSet } from '@/src/lib/secureStore';
import { requestVideoStart, requestVideoStatus } from '@/src/lib/videoAnalyzeClient';
import { resetRequestBudgetForTests } from '@/src/lib/videoAnalyzeFlow';
import { VIDEO_ANALYZE_RESUME_HINT, waitForClipPoll } from '@/src/lib/videoAnalyzePollWait';
import { resetVideoAnalysisRunForTests, startVideoAnalysis, videoAnalysisInFlight } from '@/src/lib/videoAnalyzeRun';
import {
  clearVideoAnalyzeSession,
  flushVideoAnalyzeSessionStore,
  forgetVideoAnalyzeSessionMemoryForTests,
  putVideoAnalyzeSession,
  VIDEO_ANALYZE_PERSIST_NOTICE,
} from '@/src/lib/videoAnalyzeSession';
import { readVideoReviewSession } from '@/src/lib/videoReviewStore';

import ImportScreen from '../../app/recipe/import';

const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockRouter = { push: mockPush, replace: mockReplace };

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({}),
  useRouter: () => mockRouter,
}));

jest.mock('@/src/db', () => ({
  clearGeminiImageConsent: jest.fn(async () => undefined),
  clearGeminiVideoConsent: jest.fn(async () => undefined),
  clearYoutubeConsent: jest.fn(async () => undefined),
  consentChoiceAfter: jest.fn(),
  getExtractorToken: jest.fn(async () => 'device-token'),
  getGeminiImageConsent: jest.fn(async () => null),
  getGeminiVideoConsent: jest.fn(async () => 'granted' as const),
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

jest.mock('@/src/lib/videoAnalyzePollWait', () => {
  const actual = jest.requireActual<typeof import('@/src/lib/videoAnalyzePollWait')>(
    '@/src/lib/videoAnalyzePollWait',
  );
  const bucket: (() => void)[] = [];
  const RealDate = Date;
  const clock = { now: RealDate.now() };
  class MockDate extends RealDate {
    constructor(...args: unknown[]) {
      if (args.length === 0) super(clock.now);
      else super(...(args as ConstructorParameters<typeof RealDate>));
    }
    static now(): number {
      return clock.now;
    }
  }
  global.Date = MockDate as DateConstructor;
  (globalThis as { __pendingClipPolls?: (() => void)[] }).__pendingClipPolls = bucket;
  (globalThis as { __restoreClipPollClock?: () => void }).__restoreClipPollClock = () => {
    global.Date = RealDate;
  };
  return {
    ...actual,
    waitForClipPoll: (ms: number) =>
      new Promise<void>((resolve) => {
        bucket.push(() => {
          clock.now += ms;
          resolve();
        });
      }),
  };
});

const startMock = jest.mocked(requestVideoStart);
const statusMock = jest.mocked(requestVideoStatus);
const secureSetMock = jest.mocked(secureSet);
const secureSetDefault = secureSetMock.getMockImplementation();
const tokenMock = jest.mocked(getExtractorToken);

const CLIP_OBSERVATION = {
  kind: 'step' as const,
  text: '切る',
  amountText: null,
  group: null,
  absSec: 1,
  evidence: 'audio' as const,
  clipId: '0-30',
  provenance: 'in_process' as const,
};

function resumableSession() {
  return {
    videoId: 'dQw4w9WgXcQ',
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    createdAtIso: new Date().toISOString(),
    clips: [{ start: 0, end: 30, handle: 'screen-handle-not-logged', status: 'in_progress' as const }],
  };
}

async function resumeAndLeaveDuringPoll(): Promise<void> {
  putVideoAnalyzeSession(resumableSession());
  await flushVideoAnalyzeSessionStore();
  forgetVideoAnalyzeSessionMemoryForTests();
  const first = await render(<ImportScreen />);
  expect(await screen.findByText('中断した解析を続ける')).toBeTruthy();
  await waitFor(() => {
    expect(screen.getByPlaceholderText('端末にだけ保存').props.value).toBe('device-token');
  });
  await fireEvent.press(screen.getByText('中断した解析を続ける'));
  expect(await screen.findByText('サーバーで解析中：区間 1 個のうち 完了 0・解析中 1')).toBeTruthy();
  await waitFor(() => expect(statusMock).toHaveBeenCalledTimes(1));
  expect(pendingPolls().length).toBeGreaterThan(0);
  await first.unmount();
}

async function releasePollAndSettle(): Promise<void> {
  await act(async () => {
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const waiting = pendingPolls().splice(0, pendingPolls().length);
      for (const release of waiting) release();
      if (!videoAnalysisInFlight() && pendingPolls().length === 0) {
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
        if (!videoAnalysisInFlight() && pendingPolls().length === 0) return;
      }
      await Promise.resolve();
    }
  });
  if (videoAnalysisInFlight() || pendingPolls().length > 0) {
    throw new Error('video analysis did not settle');
  }
}

function pendingPolls(): (() => void)[] {
  return (globalThis as { __pendingClipPolls?: (() => void)[] }).__pendingClipPolls ?? [];
}

const NEUTRAL_HINT = '解析はサーバーで行います。区間をすべて送り終えるまではアプリを開いたままにしてください。';
const ALL_SENT_HINT = '全区間をサーバーに送りました。アプリを閉じても解析は進みます。あとで開くと結果を受け取れます。';

describe('import video resume', () => {
  afterAll(() => {
    (globalThis as { __restoreClipPollClock?: () => void }).__restoreClipPollClock?.();
  });

  beforeEach(() => {
    jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    pendingPolls().splice(0, pendingPolls().length);
    resetVideoAnalysisRunForTests();
    resetRequestBudgetForTests();
    clearVideoAnalyzeSession();
    mockPush.mockClear();
    startMock.mockReset();
    statusMock.mockReset();
    statusMock.mockResolvedValue({ ok: true, status: 'in_progress' });
  });

  afterEach(async () => {
    statusMock.mockResolvedValue({
      ok: true,
      status: 'completed',
      observations: [CLIP_OBSERVATION],
    });
    await releasePollAndSettle();
    await cleanup();
    resetVideoAnalysisRunForTests();
    clearVideoAnalyzeSession();
    await flushVideoAnalyzeSessionStore();
    if (secureSetDefault) secureSetMock.mockImplementation(secureSetDefault);
    tokenMock.mockImplementation(async () => 'device-token');
    jest.restoreAllMocks();
  });

  it('shows the server hint before analysis starts', async () => {
    await render(<ImportScreen />);
    await fireEvent.changeText(
      screen.getByPlaceholderText('https://...'),
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    );
    expect(screen.getByText(NEUTRAL_HINT)).toBeTruthy();
    expect(screen.queryByText(/閉じても/)).toBeNull();
    expect(screen.getByText('動画を解析する')).toBeTruthy();
  });

  it('offers resume after a cold start and keeps one loop attached across remount', async () => {
    putVideoAnalyzeSession({
      videoId: 'dQw4w9WgXcQ',
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      createdAtIso: new Date().toISOString(),
      clips: [{ start: 0, end: 30, handle: 'screen-handle-not-logged', status: 'in_progress' }],
    });
    await flushVideoAnalyzeSessionStore();
    forgetVideoAnalyzeSessionMemoryForTests();

    const first = await render(<ImportScreen />);
    expect(await screen.findByText('中断した解析を続ける')).toBeTruthy();
    expect(screen.getByText(VIDEO_ANALYZE_RESUME_HINT)).toBeTruthy();
    expect(screen.getByText(ALL_SENT_HINT)).toBeTruthy();
    expect(screen.getByText('サーバーで解析中：区間 1 個のうち 完了 0・解析中 1')).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByPlaceholderText('端末にだけ保存').props.value).toBe('device-token');
    });
    await fireEvent.press(screen.getByText('中断した解析を続ける'));
    expect(await screen.findByText('サーバーで解析中：区間 1 個のうち 完了 0・解析中 1')).toBeTruthy();
    await waitFor(() => expect(statusMock).toHaveBeenCalledTimes(1));
    expect(startMock).not.toHaveBeenCalled();
    expect(screen.queryByText('中断した解析を続ける')).toBeNull();

    await first.unmount();
    await render(<ImportScreen />);
    expect(await screen.findByText('サーバーで解析中：区間 1 個のうち 完了 0・解析中 1')).toBeTruthy();
    expect(screen.queryByText('中断した解析を続ける')).toBeNull();
    expect(startMock).not.toHaveBeenCalled();
    expect(statusMock).toHaveBeenCalledTimes(1);
    statusMock.mockResolvedValue({
      ok: true,
      status: 'completed',
      observations: [CLIP_OBSERVATION],
    });
    await releasePollAndSettle();
  });

  it('resume after a cold start never starts a clip that has no handle', async () => {
    putVideoAnalyzeSession({
      videoId: 'dQw4w9WgXcQ',
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      createdAtIso: new Date().toISOString(),
      clips: [
        { start: 0, end: 30, handle: 'screen-handle-not-logged', status: 'in_progress' },
        { start: 30, end: 60, handle: null, status: 'unpolled' },
      ],
    });
    await flushVideoAnalyzeSessionStore();
    forgetVideoAnalyzeSessionMemoryForTests();
    statusMock.mockResolvedValue({ ok: true, status: 'completed', observations: [CLIP_OBSERVATION] });

    await render(<ImportScreen />);
    expect(await screen.findByText('中断した解析を続ける')).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByPlaceholderText('端末にだけ保存').props.value).toBe('device-token');
    });
    await fireEvent.press(screen.getByText('中断した解析を続ける'));
    await waitFor(() => expect(mockPush).toHaveBeenCalled());
    expect(startMock).not.toHaveBeenCalled();
    expect(statusMock).toHaveBeenCalledTimes(1);
  });

  it('shows stored progress and the unsent stage hint after a cold start', async () => {
    putVideoAnalyzeSession({
      videoId: 'dQw4w9WgXcQ',
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      createdAtIso: new Date().toISOString(),
      durationSec: 80,
      clips: [
        { start: 0, end: 20, handle: 'h.0', status: 'in_progress' },
        { start: 20, end: 40, handle: 'h.20', status: 'in_progress' },
        { start: 40, end: 60, handle: null, status: 'unpolled' },
        { start: 60, end: 80, handle: null, status: 'unpolled' },
      ],
    });
    await flushVideoAnalyzeSessionStore();
    forgetVideoAnalyzeSessionMemoryForTests();
    await render(<ImportScreen />);
    expect(await screen.findByText('中断した解析を続ける')).toBeTruthy();
    expect(screen.getByText(/完了 0・解析中 2・未開始 2/)).toBeTruthy();
    expect(
      screen.getByText(
        '区間 3〜4 はサーバーに送る前にアプリが閉じられたため未開始です。「中断した解析を続ける」は送った区間の結果だけを受け取ります。全区間をやり直すには「動画を解析する」を押してください。',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(ALL_SENT_HINT)).toBeNull();
  });

  it('does not offer resume for a stored session with no handle yet', async () => {
    putVideoAnalyzeSession({
      videoId: 'dQw4w9WgXcQ',
      sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      createdAtIso: new Date().toISOString(),
      clips: [{ start: 0, end: 30, handle: null, status: 'unpolled' }],
    });
    await flushVideoAnalyzeSessionStore();
    forgetVideoAnalyzeSessionMemoryForTests();
    await render(<ImportScreen />);
    await waitFor(() => {
      expect(screen.getByPlaceholderText('端末にだけ保存').props.value).toBe('device-token');
    });
    expect(screen.queryByText('中断した解析を続ける')).toBeNull();
    expect(startMock).not.toHaveBeenCalled();
  });

  it('opens the review after the import screen remounts onto a finished run', async () => {
    await resumeAndLeaveDuringPoll();
    expect(mockPush).not.toHaveBeenCalled();
    statusMock.mockResolvedValue({
      ok: true,
      status: 'completed',
      observations: [CLIP_OBSERVATION],
    });
    await releasePollAndSettle();
    await render(<ImportScreen />);
    await waitFor(() => expect(mockPush).toHaveBeenCalled());
    const call = mockPush.mock.calls.at(-1)?.[0] as { pathname?: string; params?: { reviewId?: string } };
    expect(call.pathname).toBe('/recipe/video-review');
    expect(typeof call.params?.reviewId).toBe('string');
    expect(readVideoReviewSession(call.params?.reviewId ?? '')?.videoId).toBe('dQw4w9WgXcQ');
  });

  it('shows a failed run when the import screen remounts after the loop ends', async () => {
    await resumeAndLeaveDuringPoll();
    statusMock.mockResolvedValue({ ok: true, status: 'failed', errorCode: 'gemini_failed' });
    await releasePollAndSettle();
    await render(<ImportScreen />);
    expect(await screen.findByText('動画解析に失敗しました')).toBeTruthy();
    expect(Alert.alert).toHaveBeenCalledWith('動画解析に失敗しました', '動画解析に失敗しました');
    expect(screen.queryByText('中断した解析を続ける')).toBeNull();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('shows an error from a finished loop when the import screen remounts', async () => {
    const secret = 'thrown-during-poll';
    await resumeAndLeaveDuringPoll();
    statusMock.mockImplementation(async () => {
      throw new Error(secret);
    });
    await releasePollAndSettle();
    await render(<ImportScreen />);
    expect(await screen.findByText('中断した解析を続ける')).toBeTruthy();
    expect(Alert.alert).toHaveBeenCalledWith('動画解析に失敗しました', '動画解析に失敗しました');
    expect(screen.queryByText(secret)).toBeNull();
    expect(mockPush).not.toHaveBeenCalled();
  });

  it('resumes with the stored token before the field is filled', async () => {
    let resolveToken: (value: string | null) => void = () => {};
    const pending = new Promise<string | null>((resolve) => {
      resolveToken = resolve;
    });
    tokenMock.mockImplementation(() => pending);
    putVideoAnalyzeSession(resumableSession());
    await flushVideoAnalyzeSessionStore();
    forgetVideoAnalyzeSessionMemoryForTests();
    await render(<ImportScreen />);
    expect(await screen.findByText('中断した解析を続ける')).toBeTruthy();
    expect(screen.getByText('サーバーで解析中：区間 1 個のうち 完了 0・解析中 1')).toBeTruthy();
    expect(screen.getByPlaceholderText('端末にだけ保存').props.value).toBe('');
    await fireEvent.press(screen.getByText('中断した解析を続ける'));
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(statusMock).not.toHaveBeenCalled();
    await act(async () => {
      resolveToken('device-token');
    });
    expect(await screen.findByText('サーバーで解析中：区間 1 個のうち 完了 0・解析中 1')).toBeTruthy();
    await waitFor(() => expect(statusMock).toHaveBeenCalledTimes(1));
    expect(startMock).not.toHaveBeenCalled();
  });

  it('shows a partial start notice while the started clips are still polling', async () => {
    startMock.mockImplementation(async (input: { start: number; end: number }) => {
      if (input.start === 40) return { ok: false, code: 'rate_limited', message: 'リクエストが多すぎます' };
      return { ok: true, handle: `h.${input.start}`, videoId: 'dQw4w9WgXcQ', start: input.start, end: input.end };
    });
    await render(<ImportScreen />);
    const running = startVideoAnalysis({
      session: {
        videoId: 'dQw4w9WgXcQ',
        sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        createdAtIso: new Date().toISOString(),
        durationSec: 80,
        clips: [0, 20, 40, 60].map((start) => ({
          start,
          end: start + 20,
          handle: null,
          status: 'unpolled' as const,
        })),
      },
      token: 'device-token',
      title: null,
      mode: 'fresh',
      readConsent: async () => 'granted',
      client: { requestVideoStart: startMock, requestVideoStatus: statusMock },
      nowMs: () => Date.now(),
      sleep: (ms) => waitForClipPoll(ms),
      startSpacingMs: 0,
    });
    expect(
      await screen.findByText(
        /解析回数の上限（1日の上限、または短時間のリクエスト数の上限）に達したため、区間 3〜4 は解析を始められませんでした/,
      ),
    ).toBeTruthy();
    expect(screen.getByText(/完了 0・解析中 2・失敗 1・未開始 1/)).toBeTruthy();
    expect(
      screen.getByText(/区間 3（0:40〜1:00）：失敗（サーバーが混み合っています。少し待ってから「中断した解析を続ける」を押してください）/),
    ).toBeTruthy();
    expect(startMock.mock.calls.map((call) => call[0].start)).toEqual([0, 20, 40]);
    await waitFor(() => expect(statusMock).toHaveBeenCalledTimes(2));
    expect(statusMock.mock.calls.map((call) => call[0].start)).toEqual([0, 20]);
    statusMock.mockResolvedValue({
      ok: true,
      status: 'completed',
      observations: [CLIP_OBSERVATION],
    });
    const result = await act(async () => {
      for (let attempt = 0; attempt < 20 && pendingPolls().length === 0; attempt += 1) {
        await Promise.resolve();
      }
      const waiting = pendingPolls().splice(0, pendingPolls().length);
      for (const release of waiting) release();
      return running;
    });
    expect(result.type).toBe('review');
  });

  it('clears running progress when a run fails and clears the stale notice when resume starts', async () => {
    putVideoAnalyzeSession(resumableSession());
    await flushVideoAnalyzeSessionStore();
    forgetVideoAnalyzeSessionMemoryForTests();
    statusMock.mockImplementation(async () => {
      throw new Error('boom');
    });
    await render(<ImportScreen />);
    expect(await screen.findByText('中断した解析を続ける')).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByPlaceholderText('端末にだけ保存').props.value).toBe('device-token');
    });
    await fireEvent.press(screen.getByText('中断した解析を続ける'));
    expect(await screen.findByText('動画解析に失敗しました')).toBeTruthy();
    expect(screen.queryByText(/サーバーで解析中/)).toBeNull();

    statusMock.mockResolvedValue({ ok: true, status: 'in_progress' });
    await fireEvent.press(screen.getByText('中断した解析を続ける'));
    expect(await screen.findByText(/サーバーで解析中/)).toBeTruthy();
    expect(screen.queryByText('動画解析に失敗しました')).toBeNull();
  });

  it('shows that this run will not survive leaving when storage rejects it', async () => {
    secureSetMock.mockImplementation(async () => {
      throw new Error('rejected');
    });
    putVideoAnalyzeSession(resumableSession());
    await flushVideoAnalyzeSessionStore();
    await render(<ImportScreen />);
    expect(await screen.findByText(VIDEO_ANALYZE_PERSIST_NOTICE)).toBeTruthy();
    expect(await screen.findByText('中断した解析を続ける')).toBeTruthy();
  });

  it('revokes photo consent from the same screen as the YouTube consent', async () => {
    jest.mocked(getGeminiImageConsent).mockResolvedValue('granted');
    jest.mocked(getYoutubeConsent).mockResolvedValue('granted');
    try {
      await render(<ImportScreen />);
      expect(await screen.findByText(/写真の解析の同意を取り消す/)).toBeTruthy();
      await fireEvent.press(screen.getByText(/写真の解析の同意を取り消す/));
      expect(clearGeminiImageConsent).toHaveBeenCalled();
    } finally {
      jest.mocked(getGeminiImageConsent).mockResolvedValue(null);
      jest.mocked(getYoutubeConsent).mockResolvedValue(null);
    }
  });
});
