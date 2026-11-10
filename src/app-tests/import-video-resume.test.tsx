import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';

import { getExtractorToken } from '@/src/db';
import { secureSet } from '@/src/lib/secureStore';
import { requestVideoStart, requestVideoStatus } from '@/src/lib/videoAnalyzeClient';
import { VIDEO_ANALYZE_FOREGROUND_HINT } from '@/src/lib/videoAnalyzePollWait';
import { resetVideoAnalysisRunForTests, videoAnalysisInFlight } from '@/src/lib/videoAnalyzeRun';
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
  clearYoutubeConsent: jest.fn(async () => undefined),
  consentChoiceAfter: jest.fn(),
  getExtractorToken: jest.fn(async () => 'device-token'),
  getRecipe: jest.fn(async () => null),
  getYoutubeConsent: jest.fn(async () => null),
  setExtractorToken: jest.fn(async () => undefined),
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
  const bucket: Array<() => void> = [];
  (globalThis as { __pendingClipPolls?: Array<() => void> }).__pendingClipPolls = bucket;
  return {
    ...actual,
    waitForClipPoll: () =>
      new Promise<void>((resolve) => {
        bucket.push(resolve);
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
  expect(await screen.findByText('区間 1/1・解析中')).toBeTruthy();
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

function pendingPolls(): Array<() => void> {
  return (globalThis as { __pendingClipPolls?: Array<() => void> }).__pendingClipPolls ?? [];
}

describe('import video resume', () => {
  beforeEach(() => {
    jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    pendingPolls().splice(0, pendingPolls().length);
    resetVideoAnalysisRunForTests();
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

  it('shows the foreground hint before analysis starts', async () => {
    await render(<ImportScreen />);
    await fireEvent.changeText(
      screen.getByPlaceholderText('https://...'),
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    );
    expect(screen.getByText(VIDEO_ANALYZE_FOREGROUND_HINT)).toBeTruthy();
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
    expect(screen.getByText(VIDEO_ANALYZE_FOREGROUND_HINT)).toBeTruthy();
    await waitFor(() => {
      expect(screen.getByPlaceholderText('端末にだけ保存').props.value).toBe('device-token');
    });
    await fireEvent.press(screen.getByText('中断した解析を続ける'));
    expect(await screen.findByText('区間 1/1・解析中')).toBeTruthy();
    await waitFor(() => expect(statusMock).toHaveBeenCalledTimes(1));
    expect(startMock).not.toHaveBeenCalled();
    expect(screen.queryByText('中断した解析を続ける')).toBeNull();

    await first.unmount();
    await render(<ImportScreen />);
    expect(await screen.findByText('区間 1/1・解析中')).toBeTruthy();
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
    expect(screen.getByPlaceholderText('端末にだけ保存').props.value).toBe('');
    await fireEvent.press(screen.getByText('中断した解析を続ける'));
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(screen.queryByText('区間 1/1・解析中')).toBeNull();
    await act(async () => {
      resolveToken('device-token');
    });
    expect(await screen.findByText('区間 1/1・解析中')).toBeTruthy();
    await waitFor(() => expect(statusMock).toHaveBeenCalledTimes(1));
    expect(startMock).not.toHaveBeenCalled();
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
});
