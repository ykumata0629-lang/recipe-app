import { parseEditRouteParams } from './routeParams';

describe('parseEditRouteParams', () => {
  it('treats no params as manual create', () => {
    expect(parseEditRouteParams({})).toEqual({ ok: true, kind: 'manual' });
    expect(parseEditRouteParams({ id: undefined, draftId: null, videoDraftId: undefined })).toEqual({
      ok: true,
      kind: 'manual',
    });
  });

  it('accepts exactly one of each param', () => {
    expect(parseEditRouteParams({ id: 'recipe-1' })).toEqual({
      ok: true,
      kind: 'manual',
      id: 'recipe-1',
    });
    expect(parseEditRouteParams({ draftId: 'draft-1' })).toEqual({
      ok: true,
      kind: 'youtube_import',
      draftId: 'draft-1',
    });
    expect(parseEditRouteParams({ videoDraftId: 'v1' })).toEqual({
      ok: true,
      kind: 'video_draft',
      videoDraftId: 'v1',
    });
    expect(parseEditRouteParams({ chatDraftId: 'c1' })).toEqual({
      ok: true,
      kind: 'chat_draft',
      chatDraftId: 'c1',
    });
    expect(parseEditRouteParams({ imageDraftId: 'p1' })).toEqual({
      ok: true,
      kind: 'image_draft',
      imageDraftId: 'p1',
    });
    expect(parseEditRouteParams({ id: 'recipe-1', chatDraftId: 'c1' })).toEqual({
      ok: false,
      reason: 'ambiguous_params',
    });
  });

  it('trims a single value and ignores unrelated keys', () => {
    expect(parseEditRouteParams({ id: '  recipe-1  ', other: 'x' })).toEqual({
      ok: true,
      kind: 'manual',
      id: 'recipe-1',
    });
  });

  it('rejects every pair and the full trio as ambiguous', () => {
    expect(parseEditRouteParams({ id: 'a', draftId: 'b' })).toEqual({
      ok: false,
      reason: 'ambiguous_params',
    });
    expect(parseEditRouteParams({ id: 'a', videoDraftId: 'c' })).toEqual({
      ok: false,
      reason: 'ambiguous_params',
    });
    expect(parseEditRouteParams({ draftId: 'b', videoDraftId: 'c' })).toEqual({
      ok: false,
      reason: 'ambiguous_params',
    });
    expect(parseEditRouteParams({ id: 'a', draftId: 'b', videoDraftId: 'c' })).toEqual({
      ok: false,
      reason: 'ambiguous_params',
    });
  });

  it('rejects arrays and blank strings as malformed', () => {
    expect(parseEditRouteParams({ id: ['a', 'b'] })).toEqual({ ok: false, reason: 'malformed_params' });
    expect(parseEditRouteParams({ draftId: ['only'] })).toEqual({ ok: false, reason: 'malformed_params' });
    expect(parseEditRouteParams({ videoDraftId: [] })).toEqual({ ok: false, reason: 'malformed_params' });
    expect(parseEditRouteParams({ id: '' })).toEqual({ ok: false, reason: 'malformed_params' });
    expect(parseEditRouteParams({ draftId: '   ' })).toEqual({ ok: false, reason: 'malformed_params' });
    expect(parseEditRouteParams({ videoDraftId: '\n' })).toEqual({ ok: false, reason: 'malformed_params' });
  });

  it('prefers malformed over ambiguous when a bad value sits beside another id', () => {
    expect(parseEditRouteParams({ id: '', videoDraftId: 'v1' })).toEqual({
      ok: false,
      reason: 'malformed_params',
    });
    expect(parseEditRouteParams({ id: ['a'], draftId: 'b' })).toEqual({
      ok: false,
      reason: 'malformed_params',
    });
  });
});
