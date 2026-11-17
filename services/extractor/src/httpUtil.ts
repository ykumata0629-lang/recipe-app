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

function timeoutError(): Error {
  const timeout = new Error('timeout');
  timeout.name = 'TimeoutError';
  return timeout;
}

type PendingDeadline = { signal: AbortSignal; done: () => void };

/** Deadlines that stay armed after headers so the body read is bounded too. */
const bodyDeadlines = new WeakMap<object, PendingDeadline>();

/**
 * One timer for the request, the headers, and the body. The timer is not
 * cleared when headers arrive; readBodyLimited clears it after the body is
 * read. A response whose body is never read is aborted when the timer fires.
 */
export async function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  timer.unref?.();
  const done = () => clearTimeout(timer);
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, signal: ctrl.signal });
  } catch (error) {
    done();
    if (ctrl.signal.aborted) throw timeoutError();
    throw error;
  }
  if (ctrl.signal.aborted) {
    done();
    throw timeoutError();
  }
  if (response && typeof response === 'object') {
    bodyDeadlines.set(response, { signal: ctrl.signal, done });
  } else {
    done();
  }
  return response;
}

export type BodyLimitedResult =
  | { ok: true; text: string }
  | { ok: false; code: 'too_large' | 'timeout' | 'read_failed' };

type BodySource = {
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  body?: ReadableStream<Uint8Array> | null;
};

function abortPromise(signal: AbortSignal | undefined): { promise: Promise<never>; cleanup: () => void } {
  if (!signal) return { promise: new Promise<never>(() => undefined), cleanup: () => undefined };
  let onAbort: () => void = () => undefined;
  const promise = new Promise<never>((_, reject) => {
    onAbort = () => reject(timeoutError());
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
  // The race below always observes this promise; avoid an unhandled rejection if it settles late.
  promise.catch(() => undefined);
  return { promise, cleanup: () => signal.removeEventListener('abort', onAbort) };
}

async function readStreamLimited(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  aborted: Promise<never>,
): Promise<BodyLimitedResult> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const step = await Promise.race([reader.read(), aborted]);
      if (step.done) break;
      total += step.value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => undefined);
        return { ok: false, code: 'too_large' };
      }
      chunks.push(step.value);
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    return { ok: false, code: isTimeoutError(error) ? 'timeout' : 'read_failed' };
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}

/**
 * Read at most maxBytes of the body. A stream body is read chunk by chunk and
 * cancelled as soon as the limit is passed, through the reader. The
 * fetchWithTimeout deadline stays active until the read ends. `cancel`, when
 * passed, is raced with that deadline; an already-aborted cancel returns
 * timeout without reading. Callers that omit it keep the deadline-only behavior.
 */
export async function readBodyLimited(
  res: BodySource,
  maxBytes: number,
  cancel?: AbortSignal,
): Promise<BodyLimitedResult> {
  const pending = bodyDeadlines.get(res);
  const deadline = pending?.signal;
  const signal = deadline && cancel ? AbortSignal.any([deadline, cancel]) : (cancel ?? deadline);
  const aborted = abortPromise(signal);
  try {
    if (cancel?.aborted) {
      if (res.body) void res.body.cancel().catch(() => undefined);
      return { ok: false, code: 'timeout' };
    }
    const advertised = Number(res.headers.get('content-length') ?? '');
    if (Number.isFinite(advertised) && advertised > maxBytes) {
      if (res.body) void res.body.cancel().catch(() => undefined);
      return { ok: false, code: 'too_large' };
    }
    if (signal?.aborted) return { ok: false, code: 'timeout' };
    if (res.body) return await readStreamLimited(res.body, maxBytes, aborted.promise);
    let text: string;
    try {
      text = await Promise.race([res.text(), aborted.promise]);
    } catch (error) {
      return { ok: false, code: isTimeoutError(error) ? 'timeout' : 'read_failed' };
    }
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return { ok: false, code: 'too_large' };
    return { ok: true, text };
  } finally {
    aborted.cleanup();
    pending?.done();
    bodyDeadlines.delete(res);
  }
}
