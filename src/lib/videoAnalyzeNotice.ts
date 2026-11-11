const DRAFT_SUFFIX = '始められた区間だけで下書きを作ります。';

const RATE_LEAD = '解析回数の上限（1日の上限、または短時間のリクエスト数の上限）に達したため、';
const QUOTA_LEAD = 'Gemini の無料枠の上限に達したため、';

/** 1-based clip numbers. A single clip is 「区間 X」, a span is 「区間 X〜Y」. */
export function clipSpanLabel(from: number, to: number): string {
  return from === to ? `区間 ${from}` : `区間 ${from}〜${to}`;
}

/**
 * Shown when a start fails. The draft sentence is only appended when at least
 * one clip already has a handle.
 */
export function startFailureNotice(
  code: string | undefined,
  from: number,
  to: number,
  anyStarted: boolean,
): string {
  const range = clipSpanLabel(from, to);
  let lead: string;
  if (code === 'rate_limited') {
    lead = `${RATE_LEAD}${range} は解析を始められませんでした。`;
  } else if (code === 'quota_exhausted') {
    lead = `${QUOTA_LEAD}${range} は解析を始められませんでした。`;
  } else {
    lead = `${range} は解析を始められませんでした。`;
  }
  if (!anyStarted) return lead;
  return `${lead}${DRAFT_SUFFIX}`;
}

/** Compact start-failure notice. `s` is 1 when any clip already started. */
export type StoredStartNotice = {
  k: 'rl' | 'qe' | 'gen';
  f: number;
  t: number;
  s: 0 | 1;
};

/**
 * Known start-failure sentences become a short code. Free text returns null
 * so it is not written to SecureStore.
 */
export function encodeStartFailureNotice(notice: string): StoredStartNotice | null {
  let rest = notice;
  let started: 0 | 1 = 0;
  if (rest.endsWith(DRAFT_SUFFIX)) {
    started = 1;
    rest = rest.slice(0, -DRAFT_SUFFIX.length);
  }
  let kind: StoredStartNotice['k'] = 'gen';
  if (rest.startsWith(RATE_LEAD)) {
    kind = 'rl';
    rest = rest.slice(RATE_LEAD.length);
  } else if (rest.startsWith(QUOTA_LEAD)) {
    kind = 'qe';
    rest = rest.slice(QUOTA_LEAD.length);
  }
  const matched = /^区間 (\d+)(?:〜(\d+))? は解析を始められませんでした。$/.exec(rest);
  if (!matched?.[1]) return null;
  const from = Number(matched[1]);
  const to = matched[2] ? Number(matched[2]) : from;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) return null;
  return { k: kind, f: from, t: to, s: started };
}

/** Rebuild the Japanese sentence from a stored code. Invalid shapes return null. */
export function decodeStartFailureNotice(stored: StoredStartNotice): string | null {
  if (stored.k !== 'rl' && stored.k !== 'qe' && stored.k !== 'gen') return null;
  if (!Number.isInteger(stored.f) || !Number.isInteger(stored.t) || stored.f < 1 || stored.t < stored.f) return null;
  if (stored.s !== 0 && stored.s !== 1) return null;
  const code = stored.k === 'rl' ? 'rate_limited' : stored.k === 'qe' ? 'quota_exhausted' : 'other';
  return startFailureNotice(code, stored.f, stored.t, stored.s === 1);
}
