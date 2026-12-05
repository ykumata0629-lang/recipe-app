import { fireEvent, render, screen } from '@testing-library/react-native';

import type { ImageRecipeDraft } from '@/src/lib/imageImport/types';

import { ImageDraftReview } from './ImageDraftReview';

function recipe(): ImageRecipeDraft {
  return {
    title: '肉じゃが',
    servingsText: null,
    servings: null,
    ingredients: [
      { name: '牛肉', amountText: null, group: null, note: null, imageIndex: 0 },
      { name: '砂糖', amountText: '大さじ1', group: '調味料', note: null, imageIndex: 1 },
    ],
    steps: [{ heading: '下ごしらえ', text: '切る', imageIndex: 0 }],
    uncertain: ['砂糖の分量がぼやけている'],
  };
}

describe('ImageDraftReview', () => {
  it('requires the unknown amount and the uncertain note before confirm', async () => {
    const onConfirm = jest.fn();
    await render(<ImageDraftReview recipe={recipe()} onConfirm={onConfirm} onCancel={jest.fn()} />);

    expect(screen.getByText('あと2件確認')).toBeTruthy();
    expect(screen.getByText('分量不明（写真に書かれていません）')).toBeTruthy();
    expect(screen.getByText('読み取りに自信がない箇所')).toBeTruthy();
    expect(screen.getByText('砂糖の分量がぼやけている')).toBeTruthy();
    expect(screen.getByText('人数不明')).toBeTruthy();
    expect(screen.getAllByText('ページ 1').length).toBeGreaterThan(0);
    expect(screen.getByText('ページ 2')).toBeTruthy();
    expect(screen.getByText('下ごしらえ').props.style).toEqual(
      expect.objectContaining({ fontWeight: '700' }),
    );
    expect(screen.getAllByText('読み取りに自信がない').length).toBeGreaterThan(0);

    const confirm = screen.getByText('この内容で確認する');
    expect(confirm).toBeDisabled();
    await fireEvent.press(confirm);
    expect(onConfirm).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByText('分量不明を確認した'));
    expect(screen.getByText('あと1件確認')).toBeTruthy();
    expect(screen.getByText('この内容で確認する')).toBeDisabled();

    await fireEvent.press(screen.getByText('読み取りを確認した'));
    expect(screen.getByText('確認できました')).toBeTruthy();
    expect(screen.getByText('この内容で確認する')).not.toBeDisabled();
    await fireEvent.press(screen.getByText('この内容で確認する'));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    const state = onConfirm.mock.calls[0][0];
    expect(state.ingredients[0].amountText).toBeNull();
    expect(state.servings).toBeNull();
  });

  it('shows the printed serving text beside 人数不明 without turning it into a count', async () => {
    const onConfirm = jest.fn();
    const printed = recipe();
    printed.servings = null;
    printed.servingsText = '2〜3人分';
    printed.uncertain = [];
    printed.ingredients = [{ name: '牛肉', amountText: '100g', group: null, note: null, imageIndex: 0 }];
    await render(<ImageDraftReview recipe={printed} onConfirm={onConfirm} onCancel={jest.fn()} />);
    expect(screen.getByText('人数不明（2〜3人分）')).toBeTruthy();
    expect(screen.queryByText('人数不明')).toBeNull();
    await fireEvent.press(screen.getByText('この内容で確認する'));
    expect(onConfirm.mock.calls[0][0].servings).toBeNull();
    expect(onConfirm.mock.calls[0][0].servingsText).toBe('2〜3人分');
  });
});
