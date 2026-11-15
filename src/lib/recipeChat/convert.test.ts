import type { RecipeDetail } from '@/src/db/types';
import type { ChatRecipe } from '@/src/shared/chat/recipeChat';
import { parseChatMessages, parseChatRecipe, trimChatHistory } from '@/src/shared/chat/recipeChat';

import { diffChatRecipe, fitsChatLimits, toChatRecipe } from './convert';

const BASE: ChatRecipe = {
  title: '肉じゃが',
  description: null,
  servings: 2,
  totalMinutes: 30,
  ingredients: [
    { name: 'じゃがいも', quantity: 2, unit: '個', note: null },
    { name: '塩', quantity: null, unit: null, note: '少々' },
  ],
  steps: ['切る', '煮る'],
};

describe('toChatRecipe', () => {
  it('sends only the editable parts and marks unknown servings as null', () => {
    const detail = {
      id: 'r1',
      title: 'カレー',
      description: '  ',
      servings: 1,
      servings_unknown: true,
      total_minutes: 0,
      notes: '秘密のメモ',
      source_url: 'https://example.com',
      image_uri: 'file:///x.jpg',
      tags: [{ id: 't', name: 'タグ' }],
      ingredients: [{ id: 'i', recipe_id: 'r1', position: 0, name: '玉ねぎ', quantity: 1, unit: '', note: null }],
      steps: [{ id: 's', recipe_id: 'r1', position: 0, text: '炒める' }],
    } as unknown as RecipeDetail;
    const chat = toChatRecipe(detail);
    expect(chat).toEqual({
      title: 'カレー',
      description: null,
      servings: null,
      totalMinutes: null,
      ingredients: [{ name: '玉ねぎ', quantity: 1, unit: null, note: null }],
      steps: ['炒める'],
    });
    expect(JSON.stringify(chat)).not.toContain('秘密のメモ');
    expect(JSON.stringify(chat)).not.toContain('example.com');
  });
});

describe('fitsChatLimits', () => {
  it('rejects a recipe with too many steps', () => {
    expect(fitsChatLimits(BASE)).toBe(true);
    expect(fitsChatLimits({ ...BASE, steps: Array.from({ length: 41 }, () => 'x') })).toBe(false);
  });
});

describe('diffChatRecipe', () => {
  it('is empty for an identical proposal', () => {
    expect(diffChatRecipe(BASE, structuredClone(BASE))).toEqual([]);
  });

  it('reports field, ingredient, and step changes', () => {
    const after: ChatRecipe = {
      ...BASE,
      servings: 4,
      ingredients: [
        { name: 'じゃがいも', quantity: 4, unit: '個', note: null },
        { name: '塩', quantity: null, unit: null, note: '少々' },
        { name: '砂糖', quantity: 1, unit: '大さじ', note: null },
      ],
      steps: ['切る', '弱火で煮る'],
    };
    expect(diffChatRecipe(BASE, after)).toEqual([
      { section: '人数', kind: 'changed', before: '2 人分', after: '4 人分' },
      { section: '材料', kind: 'changed', before: 'じゃがいも 2個', after: 'じゃがいも 4個' },
      { section: '材料', kind: 'added', before: null, after: '砂糖 1大さじ' },
      { section: '手順', kind: 'changed', before: '煮る', after: '弱火で煮る' },
    ]);
  });

  it('reports removed description and steps', () => {
    const before = { ...BASE, description: '家庭の味' };
    const after = { ...BASE, description: null, steps: ['切る'] };
    expect(diffChatRecipe(before, after)).toEqual([
      { section: '説明', kind: 'removed', before: '家庭の味', after: null },
      { section: '手順', kind: 'removed', before: '煮る', after: null },
    ]);
  });
});

describe('shared chat validation', () => {
  it('drops blank rows but rejects a missing title', () => {
    expect(parseChatRecipe({ ...BASE, steps: ['  ', '煮る'] })?.steps).toEqual(['煮る']);
    expect(parseChatRecipe({ ...BASE, title: ' ' })).toBeNull();
    expect(parseChatRecipe({ ...BASE, servings: 0 })).toBeNull();
  });

  it('keeps the newest turns and starts history with the user', () => {
    const many = Array.from({ length: 25 }, (_, index) => ({
      role: index % 2 === 0 ? ('user' as const) : ('assistant' as const),
      text: `m${index}`,
    }));
    const trimmed = trimChatHistory(many);
    expect(trimmed[0]?.role).toBe('user');
    expect(trimmed[trimmed.length - 1]?.text).toBe('m24');
    expect(parseChatMessages(trimmed)).not.toBeNull();
  });
});
