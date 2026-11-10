import {
  CLIP_MAX_COUNT,
  CLIP_MIN_SEC,
  CLIP_OVERLAP_SEC,
  CLIP_WINDOW_SEC,
  consumeStartCap,
  HANDLE_TTL_MS,
  IDEMPOTENCY_WINDOW_MS,
  issueHandle,
  lookupIdempotentStart,
  refundStartCap,
  rememberIdempotentStart,
  verifyHandle,
  fetchOfficialDuration,
  GEMINI_API_REVISION,
  parseYoutubeIsoDuration,
  planClips,
  pollClip,
  resetVideoAnalyzeCapsForTests,
  startClip,
  START_CAP_GLOBAL,
  START_CAP_PER_TOKEN,
} from './videoAnalyze';

const VIDEO_ID = 'dQw4w9WgXcQ';
const GEMINI_KEY = 'test-gemini-key';
const YOUTUBE_KEY = 'test-youtube-key';
const INTERACTIONS = 'https://generativelanguage.googleapis.com/v1beta/interactions';

function fakeResponse(status: number, payload: unknown): Response {
  const text = JSON.stringify(payload);
  return {
    status,
    headers: {
      get(name: string) {
        return name.toLowerCase() === 'content-length' ? String(Buffer.byteLength(text)) : null;
      },
    },
    text: async () => text,
  } as unknown as Response;
}

describe('planClips', () => {
  it('uses one window when the video is at most 180 seconds', () => {
    expect(planClips(180)).toEqual([{ start: 0, end: 180 }]);
    expect(planClips(175)).toEqual([{ start: 0, end: 175 }]);
  });

  it('throws on an invalid duration', () => {
    expect(() => planClips(0)).toThrow('invalid_duration');
    expect(() => planClips(-5)).toThrow('invalid_duration');
    expect(() => planClips(Number.NaN)).toThrow('invalid_duration');
    expect(() => planClips(Number.POSITIVE_INFINITY)).toThrow('invalid_duration');
  });

  it('splits a long video into 180s windows with 10s overlap, last clip at least 5s, max 8', () => {
    const partial = planClips(200);
    expect(partial).toEqual([
      { start: 0, end: 180 },
      { start: 170, end: 200 },
    ]);
    expect(partial[1].end - partial[1].start).toBeGreaterThanOrEqual(CLIP_MIN_SEC);
    expect(partial[0].end - partial[1].start).toBe(CLIP_OVERLAP_SEC);

    const clips = planClips(10_000);
    expect(clips).toHaveLength(CLIP_MAX_COUNT);
    expect(clips.length).toBeLessThanOrEqual(8);
    for (let i = 0; i < clips.length; i += 1) {
      const clip = clips[i];
      const span = clip.end - clip.start;
      expect(span).toBeGreaterThanOrEqual(CLIP_MIN_SEC);
      expect(span).toBeLessThanOrEqual(CLIP_WINDOW_SEC);
      if (i < clips.length - 1) {
        expect(span).toBe(CLIP_WINDOW_SEC);
        expect(clips[i + 1].start - clip.start).toBe(CLIP_WINDOW_SEC - CLIP_OVERLAP_SEC);
        expect(clip.end - clips[i + 1].start).toBe(CLIP_OVERLAP_SEC);
      }
    }
  });
});

describe('startClip', () => {
  it('posts a background interaction and keeps the key in the header only', async () => {
    const fetchImpl = jest.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe(INTERACTIONS);
      expect(url.includes(GEMINI_KEY)).toBe(false);
      expect(url.includes('?key=')).toBe(false);
      expect(init?.method).toBe('POST');
      const headers = init?.headers as Record<string, string>;
      expect(headers['x-goog-api-key']).toBe(GEMINI_KEY);
      expect(headers['Api-Revision']).toBe(GEMINI_API_REVISION);
      expect(GEMINI_API_REVISION).toBe('2026-05-20');
      const body = JSON.parse(String(init?.body)) as { background?: boolean };
      expect(body.background).toBe(true);
      return fakeResponse(200, { id: 'interactionOk1' });
    });

    const result = await startClip({
      videoId: VIDEO_ID,
      start: 0,
      end: 30,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(result).toEqual({ ok: true, interactionId: 'interactionOk1' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('maps HTTP 429 and quota text to quota_exhausted', async () => {
    const limited = jest.fn(async () => fakeResponse(429, { error: { message: 'rate limit' } }));
    const quota = jest.fn(async () => fakeResponse(403, { error: { status: 'RESOURCE_EXHAUSTED', message: 'quota exceeded' } }));

    await expect(
      startClip({
        videoId: VIDEO_ID,
        start: 0,
        end: 30,
        fetchImpl: limited as unknown as typeof fetch,
        apiKey: GEMINI_KEY,
      }),
    ).resolves.toEqual({ ok: false, code: 'quota_exhausted' });

    await expect(
      startClip({
        videoId: VIDEO_ID,
        start: 0,
        end: 30,
        fetchImpl: quota as unknown as typeof fetch,
        apiKey: GEMINI_KEY,
      }),
    ).resolves.toEqual({ ok: false, code: 'quota_exhausted' });
  });
});

const material = {
  kind: 'material',
  name: '塩',
  amountText: '少々',
  group: null,
  text: null,
  timeSec: 12,
  evidence: 'onscreen',
  provenance: 'in_process',
};

describe('pollClip', () => {
  it('performs one GET and returns no observations while in progress', async () => {
    const fetchImpl = jest.fn(async (url: string, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      expect(url).toBe(`${INTERACTIONS}/interactionOk1`);
      expect(url.includes(GEMINI_KEY)).toBe(false);
      return fakeResponse(200, { status: 'in_progress', model_output: '{"observations":[]}' });
    });
    const result = await pollClip({
      interactionId: 'interactionOk1',
      start: 30,
      end: 210,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true, status: 'in_progress' });
    expect(result).not.toHaveProperty('observations');
  });

  it('parses model_output JSON string or object and drops invalid rows', async () => {
    const sentinel = 'RAW_PAYLOAD_SENTINEL_7f3a';
    const stringFetch = jest.fn(async () =>
      fakeResponse(200, {
        status: 'completed',
        debugNote: sentinel,
        model_output: JSON.stringify({
          observations: [material, { kind: 'nope', name: 'x' }, { kind: 'material', name: '', amountText: null, group: null, evidence: 'audio', provenance: 'in_process' }],
        }),
      }),
    );
    const fromString = await pollClip({
      interactionId: 'interactionOk1',
      start: 30,
      end: 210,
      fetchImpl: stringFetch as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(fromString).toEqual({
      ok: true,
      status: 'completed',
      observations: [
        {
          kind: 'material',
          name: '塩',
          amountText: '少々',
          group: null,
          absSec: 42,
          evidence: 'onscreen',
          clipId: '30-210',
          clipStartSec: 30,
          clipEndSec: 210,
          provenance: 'in_process',
        },
      ],
    });
    expect(JSON.stringify(fromString)).not.toContain(sentinel);
    expect(JSON.stringify(fromString)).not.toContain('model_output');

    const objectFetch = jest.fn(async () =>
      fakeResponse(200, {
        status: 'completed',
        model_output: { observations: [{ ...material, timeSec: 1 }] },
      }),
    );
    const fromObject = await pollClip({
      interactionId: 'interactionOk1',
      start: 10,
      end: 40,
      fetchImpl: objectFetch as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(fromObject).toMatchObject({
      ok: true,
      status: 'completed',
      observations: [{ absSec: 11, clipId: '10-40', clipStartSec: 10, clipEndSec: 40 }],
    });
  });

  it('maps a failed interaction that mentions quota to quota_exhausted', async () => {
    const fetchImpl = jest.fn(async () =>
      fakeResponse(200, { status: 'failed', error: { message: 'quota exceeded for this project' } }),
    );
    const result = await pollClip({
      interactionId: 'interactionOk1',
      start: 0,
      end: 30,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: true, status: 'failed', errorCode: 'quota_exhausted' });
  });
});

describe('parseYoutubeIsoDuration', () => {
  it('parses YouTube ISO-8601 durations', () => {
    expect(parseYoutubeIsoDuration('PT16M47S')).toBe(16 * 60 + 47);
    expect(parseYoutubeIsoDuration('PT1H2M3S')).toBe(3600 + 120 + 3);
    expect(parseYoutubeIsoDuration('PT45S')).toBe(45);
    expect(parseYoutubeIsoDuration('PT2M')).toBe(120);
    expect(parseYoutubeIsoDuration('PT0S')).toBeNull();
    expect(parseYoutubeIsoDuration('P1DT1H')).toBeNull();
    expect(parseYoutubeIsoDuration('PT')).toBeNull();
  });
});

describe('fetchOfficialDuration', () => {
  it('calls videos.list part=contentDetails and does not log the key', async () => {
    const logs: string[] = [];
    const spy = jest.spyOn(console, 'error').mockImplementation((message?: unknown) => {
      logs.push(String(message));
    });
    const fetchImpl = jest.fn(async (url: string) => {
      const parsed = new URL(url);
      expect(`${parsed.origin}${parsed.pathname}`).toBe('https://www.googleapis.com/youtube/v3/videos');
      expect(parsed.searchParams.get('part')).toBe('contentDetails');
      expect(parsed.searchParams.get('id')).toBe(VIDEO_ID);
      expect(parsed.searchParams.get('key')).toBe(YOUTUBE_KEY);
      return fakeResponse(200, { items: [{ contentDetails: { duration: 'PT16M47S' } }] });
    });
    try {
      const seconds = await fetchOfficialDuration({
        videoId: VIDEO_ID,
        apiKey: YOUTUBE_KEY,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect(seconds).toBe(16 * 60 + 47);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(logs.join('\n').includes(YOUTUBE_KEY)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('consumeStartCap', () => {
  afterEach(() => {
    resetVideoAnalyzeCapsForTests();
  });

  it('allows 6 per token and 30 global per UTC day, then resets on the next day', () => {
    const day1 = Date.parse('2026-01-01T12:00:00.000Z');
    const tokenA = 'a'.repeat(64);
    for (let i = 0; i < START_CAP_PER_TOKEN; i += 1) {
      expect(consumeStartCap(tokenA, day1)).toEqual({ ok: true });
    }
    expect(consumeStartCap(tokenA, day1)).toEqual({ ok: false, code: 'rate_limited' });

    for (let i = 0; i < START_CAP_GLOBAL - START_CAP_PER_TOKEN; i += 1) {
      expect(consumeStartCap(`t${i}`.padEnd(64, 'b'), day1)).toEqual({ ok: true });
    }
    expect(consumeStartCap('c'.repeat(64), day1)).toEqual({ ok: false, code: 'rate_limited' });

    const day2 = Date.parse('2026-01-02T00:00:00.000Z');
    expect(consumeStartCap(tokenA, day2)).toEqual({ ok: true });
    expect(consumeStartCap('c'.repeat(64), day2)).toEqual({ ok: true });
  });

  it('refunds the same UTC day token and global counts and ignores an empty or other day', () => {
    const day1 = Date.parse('2026-01-01T12:00:00.000Z');
    const day2 = Date.parse('2026-01-02T00:00:00.000Z');
    const tokenA = 'a'.repeat(64);
    expect(consumeStartCap(tokenA, day1)).toEqual({ ok: true });
    refundStartCap(tokenA, day1);
    for (let i = 0; i < START_CAP_PER_TOKEN; i += 1) {
      expect(consumeStartCap(tokenA, day1)).toEqual({ ok: true });
    }
    expect(consumeStartCap(tokenA, day1)).toEqual({ ok: false, code: 'rate_limited' });

    refundStartCap(tokenA, day2);
    expect(consumeStartCap(tokenA, day1)).toEqual({ ok: false, code: 'rate_limited' });
    refundStartCap(tokenA, day1);
    expect(consumeStartCap(tokenA, day1)).toEqual({ ok: true });
    refundStartCap('missing'.padEnd(64, 'z'), day1);
  });
});

describe('video analyze handle', () => {
  const token = 'device-token';
  const interactionId = 'interactionOk1';
  const now = Date.parse('2026-06-01T00:00:00.000Z');

  function issued(overrides: Partial<Parameters<typeof issueHandle>[0]> = {}) {
    return issueHandle({
      token,
      videoId: VIDEO_ID,
      start: 0,
      end: 30,
      interactionId,
      apiKey: GEMINI_KEY,
      issuedAtMs: now,
      ...overrides,
    });
  }

  it('hides the interaction id and verifies only the same token', () => {
    const handle = issued();
    expect(handle).toBeTruthy();
    expect(handle!.includes(interactionId)).toBe(false);
    expect(handle!.split('.')).toHaveLength(3);
    const ok = verifyHandle(handle!, token, GEMINI_KEY, now);
    expect(ok).toEqual({ ok: true, interactionId, videoId: VIDEO_ID, start: 0, end: 30, issuedAtMs: now });
    expect(verifyHandle(handle!, 'other-device', GEMINI_KEY, now)).toMatchObject({ ok: false, code: 'invalid_handle' });
  });

  it('rejects a flipped mac byte, an expired issue time, and a future issue time', () => {
    const handle = issued()!;
    const parts = handle.split('.');
    const mac = Buffer.from(parts[2] ?? '', 'base64url');
    mac[0] = mac[0]! ^ 0x01;
    parts[2] = mac.toString('base64url');
    expect(verifyHandle(parts.join('.'), token, GEMINI_KEY, now)).toMatchObject({ ok: false, code: 'invalid_handle' });
    const expired = issued({ issuedAtMs: now - 25 * 60 * 60 * 1000 })!;
    expect(verifyHandle(expired, token, GEMINI_KEY, now)).toMatchObject({ ok: false, code: 'expired_handle' });
    expect(HANDLE_TTL_MS).toBe(24 * 60 * 60 * 1000);
    const future = issued({ issuedAtMs: now + 61_000 })!;
    expect(verifyHandle(future, token, GEMINI_KEY, now)).toMatchObject({ ok: false, code: 'invalid_handle' });
  });

  it('returns the same interaction id that was issued', () => {
    const handle = issued()!;
    const verified = verifyHandle(handle, token, GEMINI_KEY, now + 1000);
    expect(verified.ok).toBe(true);
    if (verified.ok) expect(verified.interactionId).toBe(interactionId);
  });

  it('replays a start inside the window and allows a new one after it', () => {
    resetVideoAnalyzeCapsForTests();
    const hash = 'ab'.repeat(32);
    rememberIdempotentStart(hash, VIDEO_ID, 0, 30, 'handle-a', now);
    expect(lookupIdempotentStart(hash, VIDEO_ID, 0, 30, now + IDEMPOTENCY_WINDOW_MS - 1)).toBe('handle-a');
    expect(lookupIdempotentStart(hash, VIDEO_ID, 0, 30, now + IDEMPOTENCY_WINDOW_MS)).toBeNull();
    resetVideoAnalyzeCapsForTests();
    expect(lookupIdempotentStart(hash, VIDEO_ID, 0, 30, now)).toBeNull();
  });
});
