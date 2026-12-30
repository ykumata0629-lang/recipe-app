import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';

import { createRecipe } from '@/src/db/recipes';
import { GEMINI_MODEL_ID } from '@/src/shared/gemini/constants';
import { clearVideoReviewSession, putVideoReviewSession } from '@/src/lib/videoReviewStore';
import type { ReconcileDraft } from '@/src/shared/reconcile/types';

import VideoReviewScreen from '../../app/recipe/video-review';

const mockParams: { current: { reviewId?: string } } = { current: {} };
const mockReplace = jest.fn();
const mockBack = jest.fn();

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams.current,
  useRouter: () => ({ replace: mockReplace, back: mockBack, push: jest.fn() }),
}));

jest.mock('@/src/db/recipes', () => ({
  createRecipe: jest.fn(),
}));

jest.mock('@/src/lib/videoReviewStore', () => {
  const actual = jest.requireActual<typeof import('@/src/lib/videoReviewStore')>('@/src/lib/videoReviewStore');
  return {
    ...actual,
    clearVideoReviewSession: jest.fn((id?: string) => {
      actual.clearVideoReviewSession(id);
    }),
  };
});

const createRecipeMock = jest.mocked(createRecipe);
const clearMock = jest.mocked(clearVideoReviewSession);
const actualStore = jest.requireActual<typeof import('@/src/lib/videoReviewStore')>('@/src/lib/videoReviewStore');

function saveableDraft(): ReconcileDraft {
  return {
    materials: [
      {
        name: '塩',
        group: null,
        candidates: [{ amountText: '一つまみ', source: 'video', provenance: 'in_process', absSec: 4 }],
        selectedAmountText: '一つまみ',
        status: 'matched',
        flags: [],
      },
    ],
    steps: [
      {
        text: '混ぜる',
        absSec: 10,
        timeLabel: '目安',
        clipId: 'clip-a',
        provenance: 'in_process',
        sources: [{ clipId: 'clip-a', absSec: 10, provenance: 'in_process' }],
        flags: [],
      },
    ],
    coverage: { processed: [[0, 20]], failed: [], unprocessed: [], complete: true },
    warnings: [],
    provenance: {
      video: { retrievedAt: '2026-05-01T00:00:00.000Z', expiresAt: null },
    },
  };
}

function putSaveableReview(): string {
  return putVideoReviewSession({
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    videoId: 'dQw4w9WgXcQ',
    modelId: GEMINI_MODEL_ID,
    draft: saveableDraft(),
    title: '星空シチュー',
  });
}

describe('video review save after create', () => {
  beforeEach(() => {
    mockParams.current = {};
    mockReplace.mockReset();
    mockBack.mockReset();
    createRecipeMock.mockReset();
    createRecipeMock.mockResolvedValue('recipe-9');
    clearMock.mockReset();
    clearMock.mockImplementation((id?: string) => {
      actualStore.clearVideoReviewSession(id);
    });
    actualStore.clearVideoReviewSession();
    jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
  });

  afterEach(() => {
    actualStore.clearVideoReviewSession();
    jest.restoreAllMocks();
  });

  it('does not create a second recipe when clearing the review fails after create', async () => {
    const id = putSaveableReview();
    mockParams.current = { reviewId: id };
    clearMock.mockImplementationOnce(() => {
      throw new Error('セッションを消せませんでした');
    });
    await render(<VideoReviewScreen />);
    await fireEvent.press(screen.getByText('この内容で保存'));
    await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('保存エラー', 'セッションを消せませんでした'));
    expect(createRecipeMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('保存中…')).toBeNull();
    expect(actualStore.readVideoReviewSession(id)).not.toBeNull();
    await fireEvent.press(screen.getByText('この内容で保存'));
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/recipe/recipe-9'));
    expect(createRecipeMock).toHaveBeenCalledTimes(1);
    expect(actualStore.readVideoReviewSession(id)).toBeNull();
  });

  it('does not create a second recipe when navigation fails after create', async () => {
    const id = putSaveableReview();
    mockParams.current = { reviewId: id };
    mockReplace.mockImplementationOnce(() => {
      throw new Error('遷移できません');
    });
    await render(<VideoReviewScreen />);
    await fireEvent.press(screen.getByText('この内容で保存'));
    await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('保存エラー', '遷移できません'));
    expect(createRecipeMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('保存中…')).toBeNull();
    await fireEvent.press(screen.getByText('この内容で保存'));
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/recipe/recipe-9'));
    expect(createRecipeMock).toHaveBeenCalledTimes(1);
    expect(mockReplace).toHaveBeenCalledTimes(2);
  });

  it('creates again when create itself failed', async () => {
    const id = putSaveableReview();
    mockParams.current = { reviewId: id };
    createRecipeMock.mockReset();
    createRecipeMock.mockRejectedValueOnce(new Error('ディスクがいっぱいです')).mockResolvedValueOnce('recipe-2');
    await render(<VideoReviewScreen />);
    await fireEvent.press(screen.getByText('この内容で保存'));
    await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('保存エラー', 'ディスクがいっぱいです'));
    expect(createRecipeMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('保存中…')).toBeNull();
    await fireEvent.press(screen.getByText('この内容で保存'));
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/recipe/recipe-2'));
    expect(createRecipeMock).toHaveBeenCalledTimes(2);
  });
});
