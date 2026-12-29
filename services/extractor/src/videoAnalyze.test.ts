import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { GEMINI_MODEL_ID } from '../shared-generated/gemini/constants';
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
  GEMINI_MODEL,
  parseYoutubeIsoDuration,
  extractCompletedModelSource,
  planClips,
  pollClip,
  resetVideoAnalyzeCapsForTests,
  startClip,
  START_CAP_GLOBAL,
  START_CAP_PER_TOKEN,
} from './videoAnalyze';

const COMPLETED_STEPS_FIXTURE = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'interaction-completed-steps.json'), 'utf8'),
) as { id: string; status: string };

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
      const body = JSON.parse(String(init?.body)) as { background?: boolean; model?: string };
      expect(body.background).toBe(true);
      expect(body.model).toBe(GEMINI_MODEL);
      expect(GEMINI_MODEL).toBe('gemini-4-hydrogen');
      expect(GEMINI_MODEL).toBe(GEMINI_MODEL_ID);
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
  it('performs one GET and returns no observations while in progress, ignoring leftover output', async () => {
    const sentinel = 'RAW_PAYLOAD_SENTINEL_7f3a';
    const fetchImpl = jest.fn(async (url: string, init?: RequestInit) => {
      expect(init?.method).toBe('GET');
      expect(url).toBe(`${INTERACTIONS}/interactionOk1`);
      expect(url.includes(GEMINI_KEY)).toBe(false);
      return fakeResponse(200, {
        status: 'in_progress',
        debugNote: sentinel,
        model_output: '{"observations":[]}',
        outputs: [],
        steps: [
          {
            type: 'model_output',
            content: [
              {
                type: 'text',
                text: '{"observations":[{"kind":"material","name":"塩","amountText":"少々","group":null,"text":null,"timeSec":1,"evidence":"onscreen","provenance":"in_process"}]}',
              },
            ],
          },
        ],
      });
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
    const encoded = JSON.stringify(result);
    expect(encoded).not.toContain(sentinel);
    expect(encoded).not.toContain('model_output');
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
    expect(JSON.stringify(result)).not.toContain('quota exceeded');
  });

  it('keeps an allowlisted Gemini error code and status and drops the message', async () => {
    const secret = 'end_offset past the video https://leak.example/secret';
    const fetchImpl = jest.fn(async () =>
      fakeResponse(200, {
        id: 'v1_SECRET_INTERACTION',
        status: 'failed',
        error: { code: 400, status: 'INVALID_ARGUMENT', message: secret },
      }),
    );
    const result = await pollClip({
      interactionId: 'interactionOk1',
      start: 510,
      end: 608,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(result).toEqual({
      ok: true,
      status: 'failed',
      errorCode: 'gemini_failed',
      detail: '400_INVALID_ARGUMENT',
    });
    const encoded = JSON.stringify(result);
    expect(encoded).not.toContain(secret);
    expect(encoded).not.toContain('https://');
    expect(encoded).not.toContain('v1_SECRET_INTERACTION');
    expect(encoded).not.toContain(GEMINI_KEY);

    const messageOnly = await pollClip({
      interactionId: 'interactionOk1',
      start: 0,
      end: 30,
      fetchImpl: jest.fn(async () =>
        fakeResponse(200, {
          status: 'failed',
          error: { code: 400, status: 'not a status', message: 'INVALID_ARGUMENT ' + secret },
        }),
      ) as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(messageOnly).toEqual({ ok: true, status: 'failed', errorCode: 'gemini_failed', detail: '400' });
    expect(JSON.stringify(messageOnly)).not.toContain('INVALID_ARGUMENT');
    expect(JSON.stringify(messageOnly)).not.toContain(secret);

    const statusOnly = await pollClip({
      interactionId: 'interactionOk1',
      start: 0,
      end: 30,
      fetchImpl: jest.fn(async () =>
        fakeResponse(200, { status: 'failed', error: { status: 'INTERNAL', message: secret } }),
      ) as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(statusOnly).toEqual({ ok: true, status: 'failed', errorCode: 'gemini_failed', detail: 'INTERNAL' });
    expect(JSON.stringify(statusOnly)).not.toContain(secret);

    const tooLong = 'A'.repeat(41);
    const rejectedStatus = await pollClip({
      interactionId: 'interactionOk1',
      start: 0,
      end: 30,
      fetchImpl: jest.fn(async () =>
        fakeResponse(200, { status: 'failed', error: { status: tooLong, message: secret } }),
      ) as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(rejectedStatus).toEqual({ ok: true, status: 'failed', errorCode: 'gemini_failed' });
    expect(JSON.stringify(rejectedStatus)).not.toContain(tooLong);
    expect(JSON.stringify(rejectedStatus)).not.toContain(secret);
  });

  it('treats documented terminal statuses as failed and an unknown status as invalid_response', async () => {
    const poll = (payload: unknown) =>
      pollClip({
        interactionId: 'interactionOk1',
        start: 0,
        end: 30,
        fetchImpl: (async () => fakeResponse(200, payload)) as unknown as typeof fetch,
        apiKey: GEMINI_KEY,
      });
    expect(await poll({ status: 'incomplete' })).toEqual({ ok: true, status: 'failed', errorCode: 'gemini_failed' });
    expect(await poll({ status: 'requires_action' })).toEqual({ ok: true, status: 'failed', errorCode: 'gemini_failed' });
    expect(await poll({ status: 'cancelled' })).toEqual({ ok: true, status: 'cancelled' });
    expect(await poll({ status: 'something_new' })).toEqual({ ok: false, code: 'invalid_response' });
  });

  it('parses completed steps model_output text and ignores user_input and thought', async () => {
    const sentinel = 'RAW_PAYLOAD_SENTINEL_7f3a';
    const fixtureText =
      '{"observations":[' +
      '{"kind":"material","name":"塩","amountText":"少々","group":null,"text":null,"timeSec":1,"evidence":"onscreen","provenance":"in_process"},' +
      '{"kind":"step","name":null,"amountText":null,"group":null,"text":"切る","timeSec":2,"evidence":"audio","provenance":"in_process"}]}';
    expect(extractCompletedModelSource(COMPLETED_STEPS_FIXTURE)).toBe(fixtureText);

    const fetchImpl = jest.fn(async () => fakeResponse(200, { ...COMPLETED_STEPS_FIXTURE, debugNote: sentinel }));
    const result = await pollClip({
      interactionId: 'interactionOk1',
      start: 10,
      end: 70,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(result).toEqual({
      ok: true,
      status: 'completed',
      observations: [
        {
          kind: 'material',
          name: '塩',
          amountText: '少々',
          group: null,
          absSec: 11,
          evidence: 'onscreen',
          clipId: '10-70',
          clipStartSec: 10,
          clipEndSec: 70,
          provenance: 'in_process',
        },
        {
          kind: 'step',
          amountText: null,
          group: null,
          text: '切る',
          absSec: 12,
          evidence: 'audio',
          clipId: '10-70',
          clipStartSec: 10,
          clipEndSec: 70,
          provenance: 'in_process',
        },
      ],
    });
    const encoded = JSON.stringify(result);
    expect(encoded).not.toContain(sentinel);
    expect(encoded).not.toContain('model_output');
    expect(encoded).not.toContain(COMPLETED_STEPS_FIXTURE.id);
    expect(encoded).not.toContain('test-signature-not-real');
    expect(encoded).not.toContain('FAKEVIDEO01');
    expect(encoded).not.toContain('placeholder prompt');
  });

  it('concatenates model_output content text with no separator and prefers steps', async () => {
    const head = '{"observations":[{"kind":"mater';
    const tail =
      'ial","name":"塩","amountText":"少々","group":null,"text":null,"timeSec":1,"evidence":"onscreen","provenance":"in_process"}]}';
    const payload = {
      status: 'completed',
      model_output: '{"observations":[]}',
      outputs: [],
      steps: [
        {
          type: 'model_output',
          content: [
            { type: 'text', text: head },
            { type: 'image', uri: 'https://www.youtube.com/watch?v=FAKEVIDEO01' },
            { type: 'text', text: 12 },
            { type: 'extra', text: tail },
          ],
        },
      ],
    };
    expect(extractCompletedModelSource(payload)).toBe(head + tail);
    const fetchImpl = jest.fn(async () => fakeResponse(200, payload));
    const result = await pollClip({
      interactionId: 'interactionOk1',
      start: 30,
      end: 210,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(result).toMatchObject({
      ok: true,
      status: 'completed',
      observations: [
        {
          kind: 'material',
          name: '塩',
          absSec: 31,
          clipId: '30-210',
          clipStartSec: 30,
          clipEndSec: 210,
        },
      ],
    });
  });

  it('concatenates multiple model_output steps in order', async () => {
    const first = '{"observations":[{"kind":"st';
    const second =
      'ep","name":null,"amountText":null,"group":null,"text":"切る","timeSec":2,"evidence":"audio","provenance":"in_process"}]}';
    const payload = {
      status: 'completed',
      steps: [
        { type: 'model_output', content: [{ type: 'text', text: first }] },
        { type: 'user_input', content: [{ type: 'text', text: 'SHOULD_NOT_APPEAR' }] },
        { type: 'thought', signature: 'test-signature-not-real' },
        { type: 'model_output', content: [{ type: 'text', text: second }] },
      ],
    };
    const source = extractCompletedModelSource(payload);
    expect(source).toBe(first + second);
    expect(String(source)).not.toContain('SHOULD_NOT_APPEAR');
    expect(String(source)).not.toContain('test-signature-not-real');
    const fetchImpl = jest.fn(async () => fakeResponse(200, payload));
    const result = await pollClip({
      interactionId: 'interactionOk1',
      start: 30,
      end: 210,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(result).toEqual({
      ok: true,
      status: 'completed',
      observations: [
        {
          kind: 'step',
          amountText: null,
          group: null,
          text: '切る',
          absSec: 32,
          evidence: 'audio',
          clipId: '30-210',
          clipStartSec: 30,
          clipEndSec: 210,
          provenance: 'in_process',
        },
      ],
    });
  });

  it('falls back to top-level model_output then outputs when steps have no text', async () => {
    const outputsJson = JSON.stringify({ observations: [{ ...material, timeSec: 4 }] });
    const outputsPayload = {
      status: 'completed',
      steps: [
        { type: 'user_input', content: [{ type: 'text', text: 'placeholder prompt, not production' }] },
        { type: 'model_output', content: [{ type: 'text', text: '   ' }] },
      ],
      model_output: '   ',
      outputs: outputsJson,
    };
    expect(extractCompletedModelSource(outputsPayload)).toBe(outputsJson);
    const fromOutputs = await pollClip({
      interactionId: 'interactionOk1',
      start: 30,
      end: 210,
      fetchImpl: jest.fn(async () => fakeResponse(200, outputsPayload)) as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(fromOutputs).toMatchObject({
      ok: true,
      status: 'completed',
      observations: [{ name: '塩', absSec: 34, clipId: '30-210' }],
    });

    const objectPayload = {
      status: 'completed',
      outputs: { observations: [{ ...material, timeSec: 1 }] },
    };
    const fromObject = await pollClip({
      interactionId: 'interactionOk1',
      start: 10,
      end: 40,
      fetchImpl: jest.fn(async () => fakeResponse(200, objectPayload)) as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(fromObject).toMatchObject({
      ok: true,
      status: 'completed',
      observations: [{ absSec: 11, clipId: '10-40', clipStartSec: 10, clipEndSec: 40 }],
    });

    const arrayPayload = {
      status: 'completed',
      outputs: [{ ...material, timeSec: 3 }],
    };
    const fromArray = await pollClip({
      interactionId: 'interactionOk1',
      start: 0,
      end: 30,
      fetchImpl: jest.fn(async () => fakeResponse(200, arrayPayload)) as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(fromArray).toMatchObject({
      ok: true,
      status: 'completed',
      observations: [{ name: '塩', absSec: 3, clipId: '0-30' }],
    });

    const preferModelOutput = {
      status: 'completed',
      model_output: { observations: [{ ...material, timeSec: 2 }] },
      outputs: { observations: [{ ...material, name: '胡椒', timeSec: 3 }] },
    };
    const chosen = await pollClip({
      interactionId: 'interactionOk1',
      start: 30,
      end: 210,
      fetchImpl: jest.fn(async () => fakeResponse(200, preferModelOutput)) as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(chosen).toMatchObject({ observations: [{ name: '塩', absSec: 32 }] });
    expect(JSON.stringify(chosen)).not.toContain('胡椒');
  });

  it('returns invalid_response when completed output has no model text or is not observations', async () => {
    const bait = JSON.stringify({ observations: [{ ...material, timeSec: 1 }] });
    const noText = await pollClip({
      interactionId: 'interactionOk1',
      start: 0,
      end: 30,
      fetchImpl: jest.fn(async () =>
        fakeResponse(200, {
          id: 'v1_TESTONLY_INTERACTION',
          status: 'completed',
          steps: [
            { type: 'user_input', content: [{ type: 'text', text: bait }] },
            { type: 'thought', signature: bait },
          ],
          model_output: null,
          outputs: '',
        }),
      ) as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(noText).toEqual({ ok: false, code: 'invalid_response' });
    expect(JSON.stringify(noText)).not.toContain('v1_TESTONLY_INTERACTION');
    expect(JSON.stringify(noText)).not.toContain('塩');
    expect(extractCompletedModelSource({ status: 'completed' })).toBeNull();
    expect(
      extractCompletedModelSource({
        status: 'completed',
        steps: [{ type: 'thought', signature: 'test-signature-not-real' }],
      }),
    ).toBeNull();

    const unparseableSteps = await pollClip({
      interactionId: 'interactionOk1',
      start: 0,
      end: 30,
      fetchImpl: jest.fn(async () =>
        fakeResponse(200, {
          status: 'completed',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: 'not-json {' }] }],
          model_output: JSON.stringify({ observations: [material] }),
        }),
      ) as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(unparseableSteps).toEqual({ ok: false, code: 'invalid_response' });

    const unparseableTopLevel = await pollClip({
      interactionId: 'interactionOk1',
      start: 0,
      end: 30,
      fetchImpl: jest.fn(async () =>
        fakeResponse(200, {
          status: 'completed',
          model_output: '{"notes":"no observations key"}',
          outputs: { observations: [] },
        }),
      ) as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(unparseableTopLevel).toEqual({ ok: false, code: 'invalid_response' });
  });

  it('keeps a real empty observations list and drops invalid rows inside a valid list', async () => {
    const emptySteps = await pollClip({
      interactionId: 'interactionOk1',
      start: 0,
      end: 30,
      fetchImpl: jest.fn(async () =>
        fakeResponse(200, {
          status: 'completed',
          steps: [{ type: 'model_output', content: [{ type: 'text', text: '{"observations":[]}' }] }],
        }),
      ) as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(emptySteps).toEqual({ ok: true, status: 'completed', observations: [] });

    const emptyArray = await pollClip({
      interactionId: 'interactionOk1',
      start: 0,
      end: 30,
      fetchImpl: jest.fn(async () => fakeResponse(200, { status: 'completed', outputs: '[]' })) as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(emptyArray).toEqual({ ok: true, status: 'completed', observations: [] });

    const dropped = await pollClip({
      interactionId: 'interactionOk1',
      start: 0,
      end: 30,
      fetchImpl: jest.fn(async () =>
        fakeResponse(200, {
          status: 'completed',
          model_output: { observations: [{ kind: 'nope', name: 'x' }] },
        }),
      ) as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(dropped).toEqual({ ok: true, status: 'completed', observations: [] });
  });

  it('maps legacy materials/steps JSON when observations is absent', async () => {
    const legacy = {
      materials: [
        { name: '塩', amountText: '少々', group: null, timeSec: 1, evidence: 'onscreen' },
        { name: '胡椒', amountText: null, group: null, timeSec: 2, evidence: 'both' },
      ],
      steps: [{ text: '切る', timeSec: 3 }],
    };
    const payload = {
      status: 'completed',
      steps: [{ type: 'model_output', content: [{ type: 'text', text: JSON.stringify(legacy) }] }],
    };
    const fetchImpl = jest.fn(async () => fakeResponse(200, payload));
    const result = await pollClip({
      interactionId: 'interactionOk1',
      start: 0,
      end: 59,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(result).toEqual({
      ok: true,
      status: 'completed',
      observations: [
        {
          kind: 'material',
          name: '塩',
          amountText: '少々',
          group: null,
          absSec: 1,
          evidence: 'onscreen',
          clipId: '0-59',
          clipStartSec: 0,
          clipEndSec: 59,
          provenance: 'in_process',
        },
        {
          kind: 'material',
          name: '胡椒',
          amountText: null,
          group: null,
          absSec: 2,
          evidence: 'both',
          clipId: '0-59',
          clipStartSec: 0,
          clipEndSec: 59,
          provenance: 'in_process',
        },
        {
          kind: 'step',
          amountText: null,
          group: null,
          text: '切る',
          absSec: 3,
          evidence: 'audio',
          clipId: '0-59',
          clipStartSec: 0,
          clipEndSec: 59,
          provenance: 'in_process',
        },
      ],
    });

    const preferObservations = await pollClip({
      interactionId: 'interactionOk1',
      start: 0,
      end: 30,
      fetchImpl: jest.fn(async () =>
        fakeResponse(200, {
          status: 'completed',
          model_output: {
            observations: [{ ...material, timeSec: 1 }],
            materials: [{ name: '胡椒', amountText: null, group: null, timeSec: 2, evidence: 'both' }],
            steps: [{ text: '切る', timeSec: 3 }],
          },
        }),
      ) as unknown as typeof fetch,
      apiKey: GEMINI_KEY,
    });
    expect(preferObservations).toMatchObject({
      ok: true,
      status: 'completed',
      observations: [{ name: '塩', absSec: 1 }],
    });
    expect(JSON.stringify(preferObservations)).not.toContain('胡椒');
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

  it('allows 16 per token and 30 global per UTC day, then resets on the next day', () => {
    expect(START_CAP_PER_TOKEN).toBe(16);
    expect(START_CAP_GLOBAL).toBe(30);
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
