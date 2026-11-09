import { toRecipeInput } from './toRecipeInput';

describe('toRecipeInput', () => {
  it('maps a draft onto gemini_video columns and keeps an unknown quantity', () => {
    const input = toRecipeInput(
      {
        ingredients: [
          { name: '架空塩', quantity: null, unit: null, note: '【調味料】少々', raw: '【調味料】少々' },
          { name: '水', quantity: 200, unit: 'ml', note: null, raw: '水 200ml' },
        ],
        steps: [{ text: '煮込む' }],
      },
      {
        videoId: 'dQw4w9WgXcQ',
        modelId: null,
        fetchedAt: '2026-05-01T00:00:00.000Z',
        sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        title: '星空シチュー',
      },
    );

    expect(input.servings_unknown).toBe(true);
    expect(input.servings).toBe(1);
    expect(input.tags).toEqual([]);
    expect(input.ingredients).toEqual([
      { name: '架空塩', quantity: null, unit: null, note: '【調味料】少々' },
      { name: '水', quantity: 200, unit: 'ml', note: null },
    ]);
    expect(input.api).toEqual({
      api_source: 'gemini_video',
      api_video_id: 'dQw4w9WgXcQ',
      api_model_id: null,
      api_fetched_at: '2026-05-01T00:00:00.000Z',
      api_expires_at: null,
    });
    expect(JSON.stringify(input)).not.toContain('candidates');
    expect(JSON.stringify(input)).not.toContain('raw');
    expect(input).not.toHaveProperty('model');
  });
});