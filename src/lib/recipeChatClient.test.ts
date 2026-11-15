import type { ChatRecipe } from '@/src/shared/chat/recipeChat';

import { requestRecipeChat } from './recipeChatClient';

const RECIPE: ChatRecipe = {
  title: '肉じゃが',
  description: null,
  servings: 2,
  totalMinutes: null,
  ingredients: [{ name: 'じゃがいも', quantity: 2, unit: '個', note: null }],
  steps: ['煮る'],
};

function response(status: number, body: unknown): Response {
  return { status, text: async () => JSON.stringify(body) } as unknown as Response;
}

const base = {
  recipe: RECIPE,
  messages: [{ role: 'user' as const, text: '4人分に' }],
  geminiConsent: true,
  token: 'tok',
  endpoint: 'https://extractor.example',
};

describe('requestRecipeChat', () => {
  it('posts consent, recipe, and history with the bearer token', async () => {
    const fetchImpl = jest.fn(async () => response(200, { ok: true, reply: 'はい', proposal: RECIPE }));
    const result = await requestRecipeChat({ ...base, fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(result).toEqual({ ok: true, reply: 'はい', proposal: RECIPE });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://extractor.example/recipe-chat');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer tok');
    expect(JSON.parse(String(init.body))).toEqual({ geminiConsent: true, recipe: RECIPE, messages: base.messages });
  });

  it('sends nothing without consent or a token', async () => {
    const fetchImpl = jest.fn();
    expect(
      await requestRecipeChat({ ...base, geminiConsent: false, fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).toMatchObject({ ok: false, code: 'consent_required' });
    expect(
      await requestRecipeChat({ ...base, token: '  ', fetchImpl: fetchImpl as unknown as typeof fetch }),
    ).toMatchObject({ ok: false, code: 'not_configured' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('maps server failures to Japanese messages and rejects a malformed proposal', async () => {
    const limited = await requestRecipeChat({
      ...base,
      fetchImpl: (async () => response(429, { ok: false, code: 'rate_limited', message: 'x' })) as unknown as typeof fetch,
    });
    expect(limited).toMatchObject({ ok: false, code: 'rate_limited' });
    expect(limited.ok ? '' : limited.message).toContain('少し待って');

    const malformed = await requestRecipeChat({
      ...base,
      fetchImpl: (async () => response(200, { ok: true, reply: 'x', proposal: { title: '' } })) as unknown as typeof fetch,
    });
    expect(malformed).toMatchObject({ ok: false, code: 'bad_response' });
  });

  it('reports a network failure', async () => {
    const result = await requestRecipeChat({
      ...base,
      fetchImpl: (async () => {
        throw new TypeError('Network request failed');
      }) as unknown as typeof fetch,
    });
    expect(result).toMatchObject({ ok: false, code: 'network' });
  });
});
