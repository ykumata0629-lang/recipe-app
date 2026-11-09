import { assertVideoDraftSaveAllowed, type VideoDraftSaveSession } from './saveGuard';

const NOW = Date.parse('2026-06-01T00:00:00.000Z');

const videoMeta = {
  retrievedAt: '2026-05-01T00:00:00.000Z',
  expiresAt: '2026-07-01T00:00:00.000Z',
};

function session(provenance: VideoDraftSaveSession['provenance']): VideoDraftSaveSession {
  return { provenance };
}

describe('assertVideoDraftSaveAllowed', () => {
  it('refuses any session that still carries video provenance', () => {
    expect(assertVideoDraftSaveAllowed(session({ video: videoMeta, earliestExpiresAt: videoMeta.expiresAt }), NOW)).toEqual({
      ok: false,
      reason: 'persistence_unsupported',
    });
    expect(
      assertVideoDraftSaveAllowed(
        session({ video: videoMeta, description: videoMeta, earliestExpiresAt: videoMeta.expiresAt }),
        NOW,
      ).ok,
    ).toBe(false);
  });

  it('allows a missing session and description-only provenance', () => {
    expect(assertVideoDraftSaveAllowed(null, NOW)).toEqual({ ok: true });
    expect(
      assertVideoDraftSaveAllowed(session({ description: videoMeta, earliestExpiresAt: videoMeta.expiresAt }), NOW),
    ).toEqual({ ok: true });
  });
});
