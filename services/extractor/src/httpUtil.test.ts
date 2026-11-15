import { fetchWithTimeout, readBodyLimited } from './httpUtil';

function streamResponse(chunks: string[], options: { delayMs?: number; hang?: boolean } = {}): Response {
  const encoder = new TextEncoder();
  let index = 0;
  let pulled = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      pulled += 1;
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      if (index < chunks.length) {
        controller.enqueue(encoder.encode(chunks[index]));
        index += 1;
        return;
      }
      if (options.hang) {
        await new Promise(() => undefined);
        return;
      }
      controller.close();
    },
  });
  const res = new Response(body, { status: 200 });
  Object.defineProperty(res, 'pulledCount', { get: () => pulled });
  return res;
}

describe('readBodyLimited', () => {
  it('reads a streamed body under the cap', async () => {
    const res = streamResponse(['{"a":', '1}']);
    await expect(readBodyLimited(res, 100)).resolves.toEqual({ ok: true, text: '{"a":1}' });
  });

  it('stops reading once the cap is passed instead of buffering the whole body', async () => {
    const chunk = 'x'.repeat(1024);
    const res = streamResponse(Array.from({ length: 1000 }, () => chunk));
    const result = await readBodyLimited(res, 4096);
    expect(result).toEqual({ ok: false, code: 'too_large' });
    expect((res as unknown as { pulledCount: number }).pulledCount).toBeLessThan(10);
  });

  it('keeps the fetchWithTimeout deadline active while the body is read', async () => {
    const res = streamResponse(['{"a":'], { hang: true });
    const fetched = await fetchWithTimeout(async () => res, 'https://example.invalid/', {}, 50);
    const started = Date.now();
    await expect(readBodyLimited(fetched, 1000)).resolves.toEqual({ ok: false, code: 'timeout' });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('times out a slow text() body without a stream', async () => {
    const res = {
      status: 200,
      headers: { get: () => null },
      text: () => new Promise<string>(() => undefined),
    } as unknown as Response;
    const fetched = await fetchWithTimeout(async () => res, 'https://example.invalid/', {}, 50);
    await expect(readBodyLimited(fetched, 1000)).resolves.toEqual({ ok: false, code: 'timeout' });
  });
});
