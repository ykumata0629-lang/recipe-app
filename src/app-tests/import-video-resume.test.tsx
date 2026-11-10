import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';

import { requestVideoStart, requestVideoStatus } from '@/src/lib/videoAnalyzeClient';
import { VIDEO_ANALYZE_FOREGROUND_HINT } from '@/src/lib/videoAnalyzePollWait';
import { resetVideoAnalysisRunForTests } from '@/src/lib/videoAnalyzeRun';
import {
  clearVideoAnalyzeSession,
  flushVideoAnalyzeSessionStore,
  forgetVideoAnalyzeSessionMemoryForTests,
  putVideoAnalyzeSession,
} from '@/src/lib/videoAnalyzeSession';

import ImportScreen from '../../app/recipe/import';

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({}),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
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

function pendingPolls(): Array<() => void> {
  return (globalThis as { __pendingClipPolls?: Array<() => void> }).__pendingClipPolls ?? [];
}

describe('import video resume', () => {
  beforeEach(() => {
    jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    pendingPolls().splice(0, pendingPolls().length);
    resetVideoAnalysisRunForTests();
    clearVideoAnalyzeSession();
    startMock.mockReset();
    statusMock.mockReset();
    statusMock.mockResolvedValue({ ok: true, status: 'in_progress' });
  });

  afterEach(async () => {
    statusMock.mockResolvedValue({
      ok: true,
      status: 'completed',
      observations: [
        {
          kind: 'step',
          text: '切る',
          amountText: null,
          group: null,
          absSec: 1,
          evidence: 'audio',
          clipId: '0-30',
          provenance: 'in_process',
        },
      ],
    });
    const waiting = pendingPolls().splice(0, pendingPolls().length);
    for (const release of waiting) release();
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    resetVideoAnalysisRunForTests();
    clearVideoAnalyzeSession();
    await flushVideoAnalyzeSessionStore();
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

    first.unmount();
    await render(<ImportScreen />);
    expect(await screen.findByText('区間 1/1・解析中')).toBeTruthy();
    expect(screen.queryByText('中断した解析を続ける')).toBeNull();
    expect(startMock).not.toHaveBeenCalled();
    expect(statusMock).toHaveBeenCalledTimes(1);
  });
});
