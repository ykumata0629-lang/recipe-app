import { assertVideoDraftSaveAllowed, type VideoDraftSaveSession } from './saveGuard';

const NOW = Date.parse('2026-06-01T00:00:00.000Z');

const freshMeta = {
  retrievedAt: '2026-05-01T00:00:00.000Z',
  expiresAt: '2026-07-01T00:00:00.000Z',
};

const expiredMeta = {
  retrievedAt: '2026-05-01T00:00:00.000Z',
  expiresAt: '2026-05-15T00:00:00.000Z',
};

const unknownMeta = {
  retrievedAt: 'not-a-date',
  expiresAt: 'also-not',
};

function session(provenance: VideoDraftSaveSession['provenance']): VideoDraftSaveSession {
  return { provenance };
}

describe('assertVideoDraftSaveAllowed', () => {
  it('G1 fails closed when a video-draft save has no session', () => {
    expect(assertVideoDraftSaveAllowed({ requested: true, session: null }, NOW)).toEqual({
      ok: false,
      reason: 'missing_session',
    });
  });

  it('G2 allows every session when a video-draft save was not requested', () => {
    expect(assertVideoDraftSaveAllowed({ requested: false, session: null }, NOW)).toEqual({ ok: true });
    expect(
      assertVideoDraftSaveAllowed(
        { requested: false, session: session({ video: freshMeta, earliestExpiresAt: freshMeta.expiresAt }) },
        NOW,
      ),
    ).toEqual({ ok: true });
    expect(
      assertVideoDraftSaveAllowed(
        {
          requested: false,
          session: session({ description: expiredMeta, earliestExpiresAt: expiredMeta.expiresAt }),
        },
        NOW,
      ),
    ).toEqual({ ok: true });
  });

  it('G3 stores a fresh video session as gemini_video and refuses stale video sources', () => {
    expect(
      assertVideoDraftSaveAllowed(
        { requested: true, session: session({ video: freshMeta, earliestExpiresAt: freshMeta.expiresAt }) },
        NOW,
      ),
    ).toEqual({ ok: true, persist: 'gemini_video' });
    expect(
      assertVideoDraftSaveAllowed(
        {
          requested: true,
          session: session({
            video: freshMeta,
            description: freshMeta,
            earliestExpiresAt: freshMeta.expiresAt,
          }),
        },
        NOW,
      ),
    ).toEqual({ ok: true, persist: 'gemini_video' });
    expect(
      assertVideoDraftSaveAllowed(
        { requested: true, session: session({ video: expiredMeta, earliestExpiresAt: expiredMeta.expiresAt }) },
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'source_expired_or_unknown' });
    expect(
      assertVideoDraftSaveAllowed(
        { requested: true, session: session({ video: unknownMeta, earliestExpiresAt: null }) },
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'source_expired_or_unknown' });
    expect(
      assertVideoDraftSaveAllowed(
        {
          requested: true,
          session: session({
            video: freshMeta,
            description: expiredMeta,
            earliestExpiresAt: expiredMeta.expiresAt,
          }),
        },
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'source_expired_or_unknown' });
  });

  it('G4 checks every present description source and leaves expiry fields untouched', () => {
    const fresh = session({ description: { ...freshMeta }, earliestExpiresAt: freshMeta.expiresAt });
    expect(assertVideoDraftSaveAllowed({ requested: true, session: fresh }, NOW)).toEqual({ ok: true });
    expect(fresh.provenance.description).toEqual(freshMeta);
    expect(fresh.provenance.earliestExpiresAt).toBe(freshMeta.expiresAt);

    expect(
      assertVideoDraftSaveAllowed(
        { requested: true, session: session({ description: expiredMeta, earliestExpiresAt: expiredMeta.expiresAt }) },
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'source_expired_or_unknown' });

    expect(
      assertVideoDraftSaveAllowed(
        { requested: true, session: session({ description: unknownMeta, earliestExpiresAt: null }) },
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'source_expired_or_unknown' });

    expect(
      assertVideoDraftSaveAllowed(
        {
          requested: true,
          session: session({ description: { retrievedAt: freshMeta.retrievedAt, expiresAt: null }, earliestExpiresAt: null }),
        },
        NOW,
      ),
    ).toEqual({ ok: false, reason: 'source_expired_or_unknown' });

    expect(
      assertVideoDraftSaveAllowed({ requested: true, session: session({ earliestExpiresAt: null }) }, NOW),
    ).toEqual({ ok: true });

    expect(
      assertVideoDraftSaveAllowed(
        {
          requested: true,
          session: session({
            video: { retrievedAt: freshMeta.retrievedAt, expiresAt: null },
            description: freshMeta,
            earliestExpiresAt: freshMeta.expiresAt,
          }),
        },
        NOW,
      ),
    ).toEqual({ ok: true, persist: 'gemini_video' });

    const boundary = Date.parse(freshMeta.expiresAt);
    expect(
      assertVideoDraftSaveAllowed(
        { requested: true, session: session({ description: freshMeta, earliestExpiresAt: freshMeta.expiresAt }) },
        boundary,
      ),
    ).toEqual({ ok: false, reason: 'source_expired_or_unknown' });
  });
});
