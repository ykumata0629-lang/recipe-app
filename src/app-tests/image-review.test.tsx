import { fireEvent, render, screen } from '@testing-library/react-native';

import { putImageReviewSession, readImageReviewSession } from '@/src/lib/imageReviewStore';
import type { ImageRecipeDraft } from '@/src/lib/imageImport/types';

import ImageReviewScreen from '../../app/recipe/image-review';

const params: { current: { reviewId?: string } } = { current: {} };
const mockReplace = jest.fn();
const mockRouter = { replace: mockReplace, back: jest.fn(), push: jest.fn() };

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => params.current,
  useRouter: () => mockRouter,
}));

function recipe(title: string, name: string): ImageRecipeDraft {
  return {
    title,
    servingsText: '2人分',
    servings: 2,
    ingredients: [{ name, amountText: '100g', group: null, note: null, imageIndex: 0 }],
    steps: [{ heading: null, text: '煮る', imageIndex: null }],
    uncertain: [],
  };
}

describe('image review screen', () => {
  beforeEach(() => {
    params.current = {};
    mockReplace.mockReset();
  });

  it('keeps every recipe selectable while the result is open', async () => {
    const id = putImageReviewSession({
      recipes: [recipe('肉じゃが', '牛肉'), recipe('カレー', '玉ねぎ')],
      modelId: 'magazine-model-id',
      selectedIndex: 0,
    });
    params.current = { reviewId: id };
    await render(<ImageReviewScreen />);
    expect(screen.getByText('レシピを選択')).toBeTruthy();
    expect(screen.getByText('牛肉')).toBeTruthy();
    await fireEvent.press(screen.getByText('カレー'));
    expect(screen.getByText('玉ねぎ')).toBeTruthy();
    expect(screen.queryByText('牛肉')).toBeNull();
    await fireEvent.press(screen.getByText('この内容で確認する'));
    expect(mockReplace).toHaveBeenCalledWith({
      pathname: '/recipe/edit',
      params: { imageDraftId: expect.any(String) },
    });
    expect(readImageReviewSession(id)?.recipes.map((item) => item.title)).toEqual(['肉じゃが', 'カレー']);
  });
});