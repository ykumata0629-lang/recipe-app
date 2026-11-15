import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';

import { getExtractorToken, getRecipe } from '@/src/db';
import type { RecipeDetail } from '@/src/db/types';
import { clearAllChatDrafts, readChatDraft } from '@/src/lib/recipeChat/draftStore';
import { requestRecipeChat } from '@/src/lib/recipeChatClient';

import RecipeChatScreen from '../../app/recipe/chat';

const mockReplace = jest.fn();
const mockBack = jest.fn();
const mockRouter = { replace: mockReplace, back: mockBack, push: jest.fn(), canGoBack: () => true };

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ id: 'recipe-1' }),
  useRouter: () => mockRouter,
}));

jest.mock('@/src/db', () => ({
  getRecipe: jest.fn(),
  getExtractorToken: jest.fn(),
}));

jest.mock('@/src/lib/recipeChatClient', () => ({
  requestRecipeChat: jest.fn(),
}));

const getRecipeMock = jest.mocked(getRecipe);
const tokenMock = jest.mocked(getExtractorToken);
const chatMock = jest.mocked(requestRecipeChat);

const DETAIL = {
  id: 'recipe-1',
  title: '肉じゃが',
  description: null,
  servings: 2,
  servings_unknown: false,
  total_minutes: null,
  notes: 'メモ',
  ingredients: [{ id: 'i1', recipe_id: 'recipe-1', position: 0, name: 'じゃがいも', quantity: 2, unit: '個', note: null }],
  steps: [{ id: 's1', recipe_id: 'recipe-1', position: 0, text: '煮る' }],
  tags: [],
} as unknown as RecipeDetail;

const PROPOSAL = {
  title: '肉じゃが',
  description: null,
  servings: 4,
  totalMinutes: null,
  ingredients: [{ name: 'じゃがいも', quantity: 4, unit: '個', note: null }],
  steps: ['煮る'],
};

describe('recipe chat screen', () => {
  beforeEach(() => {
    clearAllChatDrafts();
    mockReplace.mockReset();
    getRecipeMock.mockResolvedValue(DETAIL);
    tokenMock.mockResolvedValue('tok');
    chatMock.mockReset();
    jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('asks for consent before the first send, then shows the change and hands it to the editor', async () => {
    chatMock.mockResolvedValue({ ok: true, reply: '4人分にしました', proposal: PROPOSAL });
    await render(<RecipeChatScreen />);
    await screen.findByText('4人分にして');

    await fireEvent.changeText(screen.getByLabelText('AIへのメッセージ'), '4人分にして');
    await fireEvent.press(screen.getByLabelText('送信'));
    expect(chatMock).not.toHaveBeenCalled();
    await fireEvent.press(await screen.findByText('同意して送信'));

    await screen.findByText('4人分にしました');
    expect(chatMock).toHaveBeenCalledWith(
      expect.objectContaining({
        geminiConsent: true,
        token: 'tok',
        messages: [{ role: 'user', text: '4人分にして' }],
        recipe: expect.objectContaining({ title: '肉じゃが', servings: 2 }),
      }),
    );
    expect(JSON.stringify(chatMock.mock.calls[0]?.[0].recipe)).not.toContain('メモ');
    expect(screen.getByText('＋ 4 人分')).toBeTruthy();
    expect(screen.getByText('＋ じゃがいも 4個')).toBeTruthy();

    await fireEvent.press(screen.getByText('この案を反映'));
    expect(mockReplace).toHaveBeenCalledWith({
      pathname: '/recipe/edit',
      params: { chatDraftId: expect.any(String) },
    });
    const draftId = mockReplace.mock.calls[0]?.[0].params.chatDraftId as string;
    expect(readChatDraft(draftId)).toEqual({ id: draftId, recipeId: 'recipe-1', proposal: PROPOSAL, fromYoutube: false });
  });

  it('builds a follow-up on the latest proposal and sends the history', async () => {
    chatMock
      .mockResolvedValueOnce({ ok: true, reply: '4人分にしました', proposal: PROPOSAL })
      .mockResolvedValueOnce({ ok: true, reply: '煮込み時間は20分が目安です', proposal: null });
    await render(<RecipeChatScreen />);
    await fireEvent.press(await screen.findByText('4人分にして'));
    await fireEvent.press(await screen.findByText('同意して送信'));
    await screen.findByText('4人分にしました');

    await fireEvent.changeText(screen.getByLabelText('AIへのメッセージ'), '何分煮る？');
    await fireEvent.press(screen.getByLabelText('送信'));
    await screen.findByText('煮込み時間は20分が目安です');
    expect(chatMock).toHaveBeenCalledTimes(2);
    expect(chatMock.mock.calls[1]?.[0]).toMatchObject({
      recipe: PROPOSAL,
      messages: [
        { role: 'user', text: '4人分にして' },
        { role: 'assistant', text: '4人分にしました' },
        { role: 'user', text: '何分煮る？' },
      ],
    });
    // The earlier proposal is still the one to apply.
    expect(screen.getAllByText('この案を反映')).toHaveLength(1);
  });

  it('shows a failure, keeps the text, and leaves the failed turn out of the next history', async () => {
    chatMock
      .mockResolvedValueOnce({ ok: false, code: 'rate_limited', message: '短い時間に送りすぎました' })
      .mockResolvedValueOnce({ ok: true, reply: 'はい', proposal: null });
    await render(<RecipeChatScreen />);
    await fireEvent.changeText(await screen.findByLabelText('AIへのメッセージ'), '甘くして');
    await fireEvent.press(screen.getByLabelText('送信'));
    await fireEvent.press(await screen.findByText('同意して送信'));
    await screen.findByText('短い時間に送りすぎました');
    expect(screen.getByLabelText('AIへのメッセージ').props.value).toBe('甘くして');

    await fireEvent.press(screen.getByLabelText('送信'));
    await waitFor(() => expect(chatMock).toHaveBeenCalledTimes(2));
    expect(chatMock.mock.calls[1]?.[0].messages).toEqual([{ role: 'user', text: '甘くして' }]);
  });

  it('sends once on a double tap while the token is still loading', async () => {
    tokenMock.mockClear();
    let releaseToken: (value: string) => void = () => {};
    tokenMock.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          releaseToken = resolve;
        }),
    );
    chatMock.mockResolvedValue({ ok: true, reply: 'はい', proposal: null });
    await render(<RecipeChatScreen />);
    await fireEvent.press(await screen.findByText('4人分にして'));
    await fireEvent.press(await screen.findByText('同意して送信'));
    await fireEvent.press(screen.getByText('塩分を控えめにして'));
    releaseToken('tok');
    await screen.findByText('はい');
    expect(chatMock).toHaveBeenCalledTimes(1);
    expect(tokenMock).toHaveBeenCalledTimes(1);
  });

  it('does not send when no token is saved', async () => {
    tokenMock.mockResolvedValue(null);
    await render(<RecipeChatScreen />);
    await fireEvent.press(await screen.findByText('4人分にして'));
    await fireEvent.press(await screen.findByText('同意して送信'));
    await waitFor(() => expect(Alert.alert).toHaveBeenCalledWith('トークンが未入力です', expect.any(String)));
    expect(chatMock).not.toHaveBeenCalled();
  });
});
