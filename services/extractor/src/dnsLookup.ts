import { lookup } from 'node:dns/promises';

/** Resolve every address. Callers must reject the host if any address is non-public. */
export async function lookupAddresses(hostname: string): Promise<string[]> {
  const results = await lookup(hostname, { all: true, verbatim: true });
  return results.map((row) => row.address);
}
