import { localDaysUntil, youtubeRetentionLabel } from './youtubeRetentionLabel';

describe('youtubeRetentionLabel', () => {
  const now = new Date(2026, 11, 29, 8, 0, 0);
  const later = new Date(2027, 0, 10, 23, 0, 0);

  it('counts local calendar days, including the expiry day and the same day', () => {
    expect(localDaysUntil(later, now)).toBe(12);
    expect(localDaysUntil(new Date(2027, 0, 10, 1, 0, 0), new Date(2027, 0, 10, 23, 30, 0))).toBe(0);
    expect(localDaysUntil(new Date(2027, 0, 10, 23, 0, 0), new Date(2027, 0, 11, 0, 30, 0))).toBe(-1);
  });

  it('shows the remaining local days and the expiry date for a YouTube recipe', () => {
    expect(
      youtubeRetentionLabel({ apiSource: 'youtube', expiresAt: later.toISOString(), now }),
    ).toBe('YouTubeから取得した内容は あと12日（2027/01/10まで）表示できます');
  });

  it('treats the expiry date as still today', () => {
    const day = new Date(2027, 0, 10, 23, 30, 0);
    const expires = new Date(2027, 0, 10, 1, 0, 0);
    expect(
      youtubeRetentionLabel({ apiSource: 'youtube', expiresAt: expires.toISOString(), now: day }),
    ).toBe('YouTubeから取得した内容は 今日（2027/01/10）まで表示できます');
  });

  it('says the date has passed', () => {
    const day = new Date(2027, 0, 11, 0, 30, 0);
    const expires = new Date(2027, 0, 10, 23, 0, 0);
    expect(
      youtubeRetentionLabel({ apiSource: 'youtube', expiresAt: expires.toISOString(), now: day }),
    ).toBe('YouTubeから取得した内容の表示期限（2027/01/10）は過ぎています');
  });

  it.each(['gemini', 'gemini_video', 'gemini_image', null] as const)(
    'hides the line for %s',
    (apiSource) => {
      expect(
        youtubeRetentionLabel({ apiSource, expiresAt: later.toISOString(), now }),
      ).toBeNull();
    },
  );

  it('hides a missing or unreadable expiry', () => {
    expect(youtubeRetentionLabel({ apiSource: 'youtube', expiresAt: null, now })).toBeNull();
    expect(youtubeRetentionLabel({ apiSource: 'youtube', expiresAt: 'tomorrow', now })).toBeNull();
  });
});
