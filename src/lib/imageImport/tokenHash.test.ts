import * as Crypto from 'expo-crypto';

import { hashExtractorToken } from './tokenHash';

jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: jest.fn(async () => 'hashed'),
}));

describe('hashExtractorToken', () => {
  it('hashes with sha256 and does not return the token', async () => {
    const digest = jest.mocked(Crypto.digestStringAsync);
    digest.mockClear();
    const hash = await hashExtractorToken('device-token');
    expect(digest).toHaveBeenCalledWith(Crypto.CryptoDigestAlgorithm.SHA256, 'device-token');
    expect(hash).toBe('hashed');
    expect(hash).not.toContain('device-token');
  });
});
