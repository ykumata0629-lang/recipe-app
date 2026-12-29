const DAY_MS = 24 * 60 * 60 * 1000;

function localDayUtc(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

function formatYmd(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}/${month}/${day}`;
}

/**
 * Local calendar days from `now` until `expires`. Same local date is 0.
 * A later expiry is positive. Uses the device timezone via local date parts.
 */
export function localDaysUntil(expires: Date, now: Date): number {
  return (localDayUtc(expires) - localDayUtc(now)) / DAY_MS;
}

/**
 * YouTube Data API rows only. Gemini and manual recipes have no retention line.
 * A missing or unreadable expiry is omitted. Purge rules are unchanged.
 */
export function youtubeRetentionLabel(input: {
  apiSource: string | null;
  expiresAt: string | null;
  now: Date;
}): string | null {
  if (input.apiSource !== 'youtube') return null;
  if (!input.expiresAt) return null;
  const expires = new Date(input.expiresAt);
  if (Number.isNaN(expires.getTime())) return null;
  const ymd = formatYmd(expires);
  const days = localDaysUntil(expires, input.now);
  if (days > 0) return `YouTubeから取得した内容は あと${days}日（${ymd}まで）表示できます`;
  if (days === 0) return `YouTubeから取得した内容は 今日（${ymd}）まで表示できます`;
  return `YouTubeから取得した内容の表示期限（${ymd}）は過ぎています`;
}
