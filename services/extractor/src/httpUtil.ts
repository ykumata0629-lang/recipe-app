export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const EVENT_CODE = /^[a-z0-9_]+$/;

export function emitEvent(log: ((event: string) => void) | undefined, event: string): void {
  if (!EVENT_CODE.test(event)) return;
  log?.(event);
}

export function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const name = 'name' in error ? String((error as { name?: string }).name) : '';
  return name === 'AbortError' || name === 'TimeoutError';
}

export async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...init, signal: ctrl.signal });
  } catch (error) {
    if (ctrl.signal.aborted) {
      const timeout = new Error('timeout');
      timeout.name = 'TimeoutError';
      throw timeout;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

export async function readBodyLimited(
  res: { headers: { get(name: string): string | null }; text(): Promise<string> },
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; code: 'too_large' }> {
  const advertised = Number(res.headers.get('content-length') ?? '');
  if (Number.isFinite(advertised) && advertised > maxBytes) {
    return { ok: false, code: 'too_large' };
  }
  const text = await res.text();
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > maxBytes) return { ok: false, code: 'too_large' };
  return { ok: true, text };
}
