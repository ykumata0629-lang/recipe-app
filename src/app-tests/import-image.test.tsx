import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import * as ImagePicker from 'expo-image-picker';

import { getGeminiImageConsent, setGeminiImageConsent } from '@/src/db';
import { requestImageStart, requestImageStatus } from '@/src/lib/imageAnalyzeClient';
import { resetImageAnalysisForTests } from '@/src/lib/imageAnalyzeRun';
import {
  flushImageAnalyzeSessionStore,
  putImageAnalyzeSession,
  readImageAnalyzeSession,
  resetImageAnalyzeSessionMemoryForTests,
} from '@/src/lib/imageAnalyzeSession';
import { IMAGE_TOO_MANY_MESSAGE } from '@/src/lib/imageImport/messages';
import { preparePageImages } from '@/src/lib/imageImport/prepare';
import { deleteTempUris } from '@/src/lib/imageImport/tempFiles';
import { secureSet } from '@/src/lib/secureStore';

import ImageImportScreen from '../../app/recipe/image-import';

const mockPush = jest.fn();

const mockRouter = { push: mockPush, replace: jest.fn(), back: jest.fn() };

jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
}));

jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: jest.fn(),
}));

jest.mock('@/src/db', () => ({
  getExtractorToken: jest.fn(async () => 'device-token'),
  getGeminiImageConsent: jest.fn(async () => null),
  setGeminiImageConsent: jest.fn(async () => undefined),
  clearGeminiImageConsent: jest.fn(async () => undefined),
}));

jest.mock('@/src/lib/imageAnalyzeClient', () => ({
  requestImageStart: jest.fn(),
  requestImageStatus: jest.fn(),
}));

jest.mock('@/src/lib/imageImport/prepare', () => ({
  preparePageImages: jest.fn(),
  expoPageManipulator: jest.fn(() => jest.fn()),
}));

jest.mock('@/src/lib/imageImport/tempFiles', () => ({
  deleteTempUris: jest.fn(async () => undefined),
  isDeletableTempUri: (uri: string) => uri.startsWith('file:'),
}));

jest.mock('@/src/lib/secureStore', () => ({
  secureGet: jest.fn(async () => null),
  secureSet: jest.fn(async () => undefined),
  secureDelete: jest.fn(async () => undefined),
}));

const launchMock = jest.mocked(ImagePicker.launchImageLibraryAsync);
const prepareMock = jest.mocked(preparePageImages);
const deleteMock = jest.mocked(deleteTempUris);
const startMock = jest.mocked(requestImageStart);
const statusMock = jest.mocked(requestImageStatus);
const SECRET = 'ZZIMAGEBYTESZZ';
let storedConsent: 'granted' | 'declined' | null = null;

function assets(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    uri: `file:///cache/${index + 1}.jpg`,
    width: 4000,
    height: 3000,
  }));
}

async function pick(count: number) {
  launchMock.mockResolvedValue({
    canceled: false,
    assets: assets(count),
  } as Awaited<ReturnType<typeof ImagePicker.launchImageLibraryAsync>>);
  await render(<ImageImportScreen />);
  await fireEvent.press(screen.getByText('写真を選ぶ'));
  await screen.findByText('写真 1');
}

describe('photo import screen', () => {
  beforeEach(async () => {
    mockPush.mockReset();
    launchMock.mockReset();
    prepareMock.mockReset();
    deleteMock.mockClear();
    startMock.mockReset();
    statusMock.mockReset();
    storedConsent = null;
    jest.mocked(getGeminiImageConsent).mockReset();
    jest.mocked(getGeminiImageConsent).mockImplementation(async () => storedConsent);
    jest.mocked(setGeminiImageConsent).mockReset();
    jest.mocked(setGeminiImageConsent).mockImplementation(async (value: 'granted' | 'declined') => {
      storedConsent = value;
    });
    resetImageAnalysisForTests();
    resetImageAnalyzeSessionMemoryForTests();
    await flushImageAnalyzeSessionStore();
    jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    prepareMock.mockImplementation(async (pages) => ({
      ok: true,
      images: pages.map(() => ({ mimeType: 'image/jpeg' as const, data: SECRET })),
      tempUris: pages.map((_, index) => `file:///manip/${index}.jpg`),
    }));
    startMock.mockResolvedValue({ ok: true, handle: 'aaa.bbb.ccc', model: 'primary' });
    statusMock.mockResolvedValue({
      ok: true,
      status: 'completed',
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
      model: 'primary',
      modelId: 'magazine-model-id',
    });
  });

  afterEach(async () => {
    cleanup();
    resetImageAnalysisForTests();
    await flushImageAnalyzeSessionStore();
    jest.restoreAllMocks();
  });

  it('keeps the first four photos, asks consent once, and deletes temp files before upload', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    await pick(5);
    expect(launchMock).toHaveBeenCalledWith({
      mediaTypes: ['images'],
      allowsMultipleSelection: true,
      selectionLimit: 4,
      quality: 1,
    });
    expect(screen.getByText(IMAGE_TOO_MANY_MESSAGE)).toBeTruthy();
    expect(screen.getByText('写真 4')).toBeTruthy();
    expect(screen.queryByText('写真 5')).toBeNull();

    await fireEvent.press(screen.getAllByText('下へ')[0]!);
    const uris = screen.getAllByTestId(/^thumb:/).map((node) => String(node.props.testID));
    expect(uris.slice(0, 2)).toEqual(['thumb:file:///cache/2.jpg', 'thumb:file:///cache/1.jpg']);

    await fireEvent.press(screen.getByText('解析する'));
    expect(await screen.findByText('写真の解析について')).toBeTruthy();
    expect(screen.getByText(/このアプリのサーバーは写真を保存しません/)).toBeTruthy();
    expect(screen.getByText(/Google は解析が終わるまでリクエストを保持/)).toBeTruthy();
    expect(screen.getByText(/人のレビュー担当者/)).toBeTruthy();
    expect(screen.queryByText(/写真はサーバーには残しません/)).toBeNull();
    expect(startMock).not.toHaveBeenCalled();
    expect(prepareMock).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByText('同意しない'));
    expect(setGeminiImageConsent).toHaveBeenCalledWith('declined');
    expect(screen.getByText('写真の解析に同意していないため、送りません')).toBeTruthy();
    expect(startMock).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByText('解析する'));
    expect(await screen.findByText('同意して解析')).toBeTruthy();
    await fireEvent.press(screen.getByText('同意して解析'));

    await waitFor(() => expect(mockPush).toHaveBeenCalled());
    expect(prepareMock).toHaveBeenCalledTimes(1);
    expect(startMock).toHaveBeenCalledTimes(1);
    const sent = startMock.mock.calls[0]![0];
    expect(sent.token).toBe('device-token');
    expect(sent.fallbackOf).toBeUndefined();
    expect(sent.images).toHaveLength(4);
    expect(sent.images.every((image) => image.mimeType === 'image/jpeg')).toBe(true);
    expect(deleteMock).toHaveBeenCalledWith(expect.arrayContaining(['file:///manip/0.jpg', 'file:///cache/2.jpg']));
    await flushImageAnalyzeSessionStore();
    const stored = jest.mocked(secureSet).mock.calls.map((call) => String(call[1])).join('\n');
    expect(stored).not.toContain(SECRET);
    expect(log.mock.calls.flat().join(' ')).not.toContain(SECRET);
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/recipe/image-review',
      params: { reviewId: expect.any(String) },
    });
  });

  it('skips the consent modal after a grant', async () => {
    jest.mocked(getGeminiImageConsent).mockResolvedValue('granted');
    await pick(1);
    await fireEvent.press(screen.getByText('解析する'));
    await waitFor(() => expect(startMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('写真の解析について')).toBeNull();
    expect(setGeminiImageConsent).not.toHaveBeenCalled();
  });

  it('refuses a fresh start until the unopened result is discarded', async () => {
    putImageAnalyzeSession({
      handle: 'aaa.bbb.ccc',
      issuedAtIso: new Date().toISOString(),
      role: 'primary',
      modelId: 'magazine-model-id',
      pageCount: 1,
      fallbackUsed: false,
      status: 'completed',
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
    });
    storedConsent = 'granted';
    await pick(1);
    expect(await screen.findByText('解析結果を開く')).toBeTruthy();
    expect(screen.getByText('この結果を破棄する')).toBeTruthy();
    const alerts: { text?: string; onPress?: () => void }[][] = [];
    jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
      alerts.push((buttons ?? []) as { text?: string; onPress?: () => void }[]);
    });
    await fireEvent.press(screen.getByText('解析する'));
    expect(startMock).not.toHaveBeenCalled();
    expect(prepareMock).not.toHaveBeenCalled();
    expect(screen.getByText(/未確認の解析結果があります/)).toBeTruthy();

    await fireEvent.press(screen.getByText('この結果を破棄する'));
    const discardButtons = alerts.at(-1);
    expect(discardButtons?.some((button) => button.text === 'キャンセル')).toBe(true);
    discardButtons?.find((button) => button.text === 'キャンセル')?.onPress?.();
    expect(readImageAnalyzeSession()?.recipes?.[0]?.title).toBe('肉じゃが');

    await fireEvent.press(screen.getByText('この結果を破棄する'));
    await act(async () => {
      alerts.at(-1)?.find((button) => button.text === '破棄する')?.onPress?.();
    });
    await flushImageAnalyzeSessionStore();
    expect(readImageAnalyzeSession()).toBeNull();
    expect(screen.queryByText('解析結果を開く')).toBeNull();

    await fireEvent.press(screen.getByText('解析する'));
    await waitFor(() => expect(startMock).toHaveBeenCalledTimes(1));
  });

  it('does not upload when the screen is gone before prepare settles', async () => {
    let releasePrepare: (value: Awaited<ReturnType<typeof preparePageImages>>) => void = () => undefined;
    prepareMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          releasePrepare = resolve;
        }),
    );
    storedConsent = 'granted';
    await pick(1);
    await fireEvent.press(screen.getByText('解析する'));
    await waitFor(() => expect(prepareMock).toHaveBeenCalled());
    expect(deleteMock).not.toHaveBeenCalled();
    await cleanup();
    releasePrepare({
      ok: true,
      images: [{ mimeType: 'image/jpeg', data: SECRET }],
      tempUris: ['file:///manip/0.jpg'],
    });
    await waitFor(() => expect(deleteMock).toHaveBeenCalled());
    expect(startMock).not.toHaveBeenCalled();
    const deleted = deleteMock.mock.calls.flatMap((call) => call[0] as string[]);
    expect(deleted).toEqual(expect.arrayContaining(['file:///cache/1.jpg', 'file:///manip/0.jpg']));
  });

  it('keeps a completion that arrives while the screen is unmounted', async () => {
    let releaseStatus: (value: Awaited<ReturnType<typeof requestImageStatus>>) => void = () => undefined;
    statusMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseStatus = resolve;
        }),
    );
    storedConsent = 'granted';
    await pick(1);
    await fireEvent.press(screen.getByText('解析する'));
    await waitFor(() => expect(startMock).toHaveBeenCalledTimes(1));
    await cleanup();
    releaseStatus({
      ok: true,
      status: 'completed',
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
      model: 'primary',
      modelId: 'magazine-model-id',
    });
    await flushImageAnalyzeSessionStore();
    await render(<ImageImportScreen />);
    await waitFor(() =>
      expect(mockPush).toHaveBeenCalledWith({
        pathname: '/recipe/image-review',
        params: { reviewId: expect.any(String) },
      }),
    );
  });

  it('tells the user to remove a page when the photos stay over budget', async () => {
    prepareMock.mockResolvedValue({ ok: false, code: 'over_budget' });
    await pick(1);
    jest.mocked(getGeminiImageConsent).mockResolvedValue('granted');
    await fireEvent.press(screen.getByText('解析する'));
    expect(await screen.findByText('写真がまだ大きいため送れません。ページを減らしてください')).toBeTruthy();
    expect(startMock).not.toHaveBeenCalled();
  });
});
