import { classifyYoutubeUrl, extractYouTubeVideoId, isYoutubeOwnedHost } from './videoId';

const ID = 'dQw4w9WgXcQ';

describe('extractYouTubeVideoId', () => {
  const accepted = [
    `https://www.youtube.com/watch?v=${ID}`,
    `https://youtube.com/watch?v=${ID}`,
    `https://m.youtube.com/watch?v=${ID}`,
    `https://WWW.YouTube.com/watch?v=${ID}`,
    `http://www.youtube.com/watch?v=${ID}`,
    `https://www.youtube.com/watch?v=${ID}&t=43`,
    `https://www.youtube.com/watch?v=${ID}#t=10`,
    `https://youtu.be/${ID}`,
    `https://youtu.be/${ID}?t=1`,
    `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/shorts/${ID}/`,
    `https://www.youtube.com/embed/${ID}`,
    `https://www.youtube.com/live/${ID}`,
    `https://www.youtube.com/watch?v=ab-cd_EF123`,
  ];

  it.each(accepted)('accepts %s', (url) => {
    const id = extractYouTubeVideoId(url);
    expect(id).not.toBeNull();
    expect(id).toHaveLength(11);
  });

  it('returns the id with original case', () => {
    expect(extractYouTubeVideoId(`https://youtu.be/${ID}`)).toBe(ID);
    expect(extractYouTubeVideoId('https://www.youtube.com/watch?v=ab-cd_EF123')).toBe('ab-cd_EF123');
  });

  const rejected = [
    `https://youtube.com.evil.com/watch?v=${ID}`,
    `https://www.youtube.com.evil.com/watch?v=${ID}`,
    `https://evil.com/watch?v=${ID}`,
    `https://notyoutube.com/watch?v=${ID}`,
    `https://youtu.be.evil.com/${ID}`,
    `https://www.youtube.com.attacker.test/shorts/${ID}`,
    `https://m.youtube.com.evil.com/watch?v=${ID}`,
    `https://user:pass@www.youtube.com/watch?v=${ID}`,
    `https://www.youtube.com/watch?v=short`,
    `https://www.youtube.com/watch?v=${ID}extra`,
    `https://www.youtube.com/watch?v=abcdefghij*`,
    `https://www.youtube.com/playlist?list=PL12345678901`,
    `https://www.youtube.com/@channel`,
    `https://www.youtube.com/watch?list=PL123&feature=share`,
    `https://www.youtube.com/shorts/${ID}/extra`,
    `https://youtu.be/${ID}/extra`,
    `https://www.youtube.com/v/${ID}`,
    `https://www.youtube.com/watch/v/${ID}`,
    'javascript:https://www.youtube.com/watch?v=' + ID,
    'not a url',
    `https://music.youtube.com/watch?v=${ID}`,
  ];

  it.each(rejected)('rejects spoofed or non-strict url %s', (url) => {
    expect(extractYouTubeVideoId(url)).toBeNull();
  });

  it('marks official hosts without a video id as unsupported, not as another site', () => {
    expect(classifyYoutubeUrl('https://www.youtube.com/playlist?list=PL123').kind).toBe('unsupported');
    expect(classifyYoutubeUrl(`https://youtube.com.evil.com/watch?v=${ID}`).kind).toBe('not_youtube');
  });
});

describe('isYoutubeOwnedHost', () => {
  it('accepts official hosts and subdomains and rejects lookalikes', () => {
    expect(isYoutubeOwnedHost('www.youtube.com')).toBe(true);
    expect(isYoutubeOwnedHost('evil.youtube.com')).toBe(true);
    expect(isYoutubeOwnedHost('youtu.be')).toBe(true);
    expect(isYoutubeOwnedHost('youtube.com.evil.com')).toBe(false);
    expect(isYoutubeOwnedHost('notyoutube.com')).toBe(false);
    expect(isYoutubeOwnedHost('www.youtube.com.evil.com')).toBe(false);
    expect(isYoutubeOwnedHost('youtu.be.evil.com')).toBe(false);
  });
});
