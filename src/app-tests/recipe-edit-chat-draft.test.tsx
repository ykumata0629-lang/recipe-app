import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert, type AlertButton } from 'react-native';

import { getRecipe, updateRecipe } from '@/src/db/recipes';
import type { RecipeDetail } from '@/src/db/types';
import { clearAllChatDrafts, putChatDraft } from '@/src/lib/recipeChat/draftStore';

import RecipeEditScreen from '../../app/recipe/edit';

const mockParams: { current: Record<string, string> } = { current: {} };
const mockBack = jest.fn();
const mockReplace = jest.fn();
const mockRouter = { back: mockBack, push: jest.fn(), replace: mockReplace, canGoBack: () => true };

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams.current,
  useRouter: () => mockRouter,
  useNavigation: () => ({ setOptions: jest.fn(), addListener: () => () => {} }),
}));

jest.mock('@/src/db/recipes', () => ({
  createRecipe: jest.fn(),
  updateRecipe: jest.fn(),
  getRecipe: jest.fn(),
  purgeExpiredYoutubeData: jest.fn(),
}));

const getRecipeMock = jest.mocked(getRecipe);
const updateRecipeMock = jest.mocked(updateRecipe);

function detail(overrides: Partial<RecipeDetail>): RecipeDetail {
  return {
    id: 'recipe-1',
    title: '肉じゃが',
    description: null,
    servings: 2,
    servings_unknown: false,
    servings_origin: 'api',
    source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    image_uri: null,
    image_origin: null,
    notes: '自分のメモ',
    total_minutes: 30,
    minutes_origin: 'api',
    api_source: 'youtube',
    api_video_id: 'dQw4w9WgXcQ',
    api_channel_title: 'ch',
    api_fetched_at: '2026-11-01T00:00:00.000Z',
    api_expires_at: '2026-12-01T00:00:00.000Z',
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-01T00:00:00.000Z',
    deleted_at: null,
    ingredients: [{ id: 'i', recipe_id: 'recipe-1', position: 0, name: 'じゃがいも', quantity: 2, unit: '個', note: null }],
    steps: [{ id: 's', recipe_id: 'recipe-1', position: 0, text: '煮る' }],
    tags: [{ id: 't', name: '和食' }],
    ...overrides,
  };
}

const PROPOSAL = {
  title: '肉じゃが（4人分）',
  description: null,
  servings: 4,
  totalMinutes: 30,
  ingredients: [{ name: 'じゃがいも', quantity: 4, unit: '個', note: null }],
  steps: ['弱火で煮る'],
};

describe('recipe edit with an AI chat draft', () => {
  beforeEach(() => {
    clearAllChatDrafts();
    updateRecipeMock.mockReset();
    updateRecipeMock.mockResolvedValue(undefined);
    getRecipeMock.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('fills the proposal over the saved recipe and, after confirming, saves a YouTube recipe as the user own', async () => {
    getRecipeMock.mockResolvedValue(detail({}));
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockParams.current = { chatDraftId: putChatDraft({ recipeId: 'recipe-1', proposal: PROPOSAL, fromYoutube: true }) };
    await render(<RecipeEditScreen />);
    await screen.findByDisplayValue('肉じゃが（4人分）');
    expect(screen.getByDisplayValue('弱火で煮る')).toBeTruthy();
    expect(screen.getByDisplayValue('自分のメモ')).toBeTruthy();
    expect(screen.getByText(/30日で自動削除されません/)).toBeTruthy();

    await fireEvent.press(screen.getByText('保存'));
    expect(updateRecipeMock).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith('自分のレシピとして保存', expect.any(String), expect.any(Array));
    const buttons = alert.mock.calls[0]?.[2] as AlertButton[];
    buttons.find((button) => button.text === '保存する')?.onPress?.();

    await waitFor(() => expect(updateRecipeMock).toHaveBeenCalledTimes(1));
    expect(updateRecipeMock).toHaveBeenCalledWith(
      'recipe-1',
      expect.objectContaining({
        title: '肉じゃが（4人分）',
        servings: 4,
        api: null,
        servings_origin: 'user',
        minutes_origin: 'user',
        image_origin: null,
        notes: '自分のメモ',
        tags: ['和食'],
        source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        ingredients: [expect.objectContaining({ name: 'じゃがいも', quantity: 4, unit: '個' })],
        steps: [{ text: '弱火で煮る' }],
      }),
    );
  });

  it('does not save a YouTube recipe when the confirmation is cancelled', async () => {
    getRecipeMock.mockResolvedValue(detail({}));
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockParams.current = { chatDraftId: putChatDraft({ recipeId: 'recipe-1', proposal: PROPOSAL, fromYoutube: true }) };
    await render(<RecipeEditScreen />);
    await screen.findByDisplayValue('肉じゃが（4人分）');
    await fireEvent.press(screen.getByText('保存'));
    const buttons = alert.mock.calls[0]?.[2] as AlertButton[];
    expect(buttons.map((button) => button.text)).toEqual(['キャンセル', '保存する']);
    expect(updateRecipeMock).not.toHaveBeenCalled();
  });

  it('saves a manual recipe without the ownership prompt', async () => {
    getRecipeMock.mockResolvedValue(
      detail({
        api_source: null,
        api_video_id: null,
        api_channel_title: null,
        api_fetched_at: null,
        api_expires_at: null,
        servings_origin: null,
        minutes_origin: null,
      }),
    );
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockParams.current = { chatDraftId: putChatDraft({ recipeId: 'recipe-1', proposal: PROPOSAL, fromYoutube: false }) };
    await render(<RecipeEditScreen />);
    await screen.findByDisplayValue('肉じゃが（4人分）');
    await fireEvent.press(screen.getByText('保存'));
    await waitFor(() => expect(updateRecipeMock).toHaveBeenCalledTimes(1));
    expect(alert).not.toHaveBeenCalled();
    expect(updateRecipeMock.mock.calls[0]?.[1]).toMatchObject({ api: null, servings: 4 });
  });

  it('still asks before saving when the YouTube data expired and was purged after the chat opened', async () => {
    // getRecipe purges on read, so the row comes back as a manual placeholder.
    getRecipeMock.mockResolvedValue(
      detail({
        title: 'YouTubeレシピ（再取得が必要）',
        api_source: null,
        api_video_id: null,
        api_channel_title: null,
        api_fetched_at: null,
        api_expires_at: null,
        servings_origin: null,
        minutes_origin: null,
        ingredients: [],
        steps: [],
      }),
    );
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockParams.current = { chatDraftId: putChatDraft({ recipeId: 'recipe-1', proposal: PROPOSAL, fromYoutube: true }) };
    await render(<RecipeEditScreen />);
    await screen.findByDisplayValue('肉じゃが（4人分）');
    expect(screen.getByText(/30日で自動削除されません/)).toBeTruthy();
    await fireEvent.press(screen.getByText('保存'));
    expect(updateRecipeMock).not.toHaveBeenCalled();
    expect(alert).toHaveBeenCalledWith('自分のレシピとして保存', expect.any(String), expect.any(Array));
    const buttons = alert.mock.calls[0]?.[2] as AlertButton[];
    buttons.find((button) => button.text === '保存する')?.onPress?.();
    await waitFor(() => expect(updateRecipeMock).toHaveBeenCalledTimes(1));
    expect(updateRecipeMock.mock.calls[0]?.[1]).toMatchObject({
      api: null,
      servings_origin: 'user',
      minutes_origin: 'user',
    });
  });

  it('closes when the chat draft is gone', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockParams.current = { chatDraftId: 'missing' };
    await render(<RecipeEditScreen />);
    await waitFor(() => expect(alert).toHaveBeenCalledWith('エラー', expect.stringContaining('AIの提案')));
    expect(getRecipeMock).not.toHaveBeenCalled();
    expect(updateRecipeMock).not.toHaveBeenCalled();
  });
});
