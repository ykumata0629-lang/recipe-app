import * as Crypto from 'expo-crypto';

/** SHA-256 hex of the extractor token. The token itself is never stored. */
export async function hashExtractorToken(token: string): Promise<string> {
  return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, token);
}
