import type { SecHttp } from "../sources/http";

/**
 * SEC's published fair-access ceiling is 10 requests/second. 110ms between
 * outbound requests (~9.1 req/s) keeps us safely below 10 req/s even under
 * timer jitter.
 */
const DEFAULT_MIN_REQUEST_INTERVAL_MS = 110;
const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_RETRIES = 3;
const DEFAULT_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 60_000;

export interface NodeFetchHttpOptions {
  userAgent: string;
  timeoutMs?: number;
  /** Minimum interval between requests in ms (default: 110ms, <= 10 req/s). */
  minRequestIntervalMs?: number;
  /** Retry attempts for 429/503/5xx and transport failures (default: 3). */
  retries?: number;
  /** Base exponential-backoff delay in ms (default: 500). */
  retryDelayMs?: number;
  /** Overridable for tests so the suite never touches the network. */
  fetcher?: typeof fetch;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_RETRY_DELAY_MS, Math.ceil(seconds * 1000));
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, timestamp - Date.now()));
  }
  return null;
}

function computeRetryDelayMs(baseDelayMs: number, attempt: number, retryAfterMs: number | null): number {
  const capped = baseDelayMs <= 0 ? 0 : Math.min(MAX_RETRY_DELAY_MS, baseDelayMs * 2 ** attempt);
  const floor = Math.floor(capped * 0.75);
  const span = Math.max(1, capped - floor);
  const jittered = capped <= 0 ? 0 : floor + Math.floor(Math.random() * span);
  return Math.min(MAX_RETRY_DELAY_MS, Math.max(jittered, retryAfterMs ?? 0));
}

function parseContentRangeTotal(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const match = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(headerValue.trim());
  if (!match || !match[1]) return null;
  const total = Number(match[1]);
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

function httpStatusError(message: string, status: number): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

class NonRetryableHttpError extends Error {
  public readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * Concrete SecHttp over Node's global fetch: the CLI/runtime boundary that
 * owns pacing (<= 10 req/s for SEC fair access), User-Agent, 429/503 retry
 * with backoff, non-2xx body cancellation, and byte-range requests. Library
 * modules never touch this; the host application injects it. HTTP errors throw
 * with a numeric `status` property so fetchers can treat 404 as "not
 * published" without importing an HTTP client type into the library.
 */
export function nodeFetchHttp(
  options: NodeFetchHttpOptions,
): Required<Pick<SecHttp, "getRange">> & SecHttp {
  const userAgent = options.userAgent.trim();
  if (!userAgent) {
    throw new Error("nodeFetchHttp requires a non-empty SEC User-Agent");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const minRequestIntervalMs = options.minRequestIntervalMs ?? DEFAULT_MIN_REQUEST_INTERVAL_MS;
  const retries = options.retries ?? DEFAULT_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const fetcher = options.fetcher ?? fetch;

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`timeoutMs must be a positive finite number, got ${timeoutMs}`);
  }
  if (!Number.isFinite(minRequestIntervalMs) || minRequestIntervalMs < 0) {
    throw new Error(`minRequestIntervalMs must be a non-negative finite number, got ${minRequestIntervalMs}`);
  }
  if (!Number.isInteger(retries) || retries < 0) {
    throw new Error(`retries must be a non-negative integer, got ${retries}`);
  }
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new Error(`retryDelayMs must be a non-negative finite number, got ${retryDelayMs}`);
  }

  let nextRequestAt = 0;
  let paceQueue: Promise<void> = Promise.resolve();

  const pace = (): Promise<void> => {
    const slot = paceQueue.then(async () => {
      let wait = nextRequestAt - Date.now();
      while (wait > 0) {
        await sleep(wait);
        wait = nextRequestAt - Date.now();
      }
      nextRequestAt = Math.max(nextRequestAt, Date.now() + minRequestIntervalMs);
    });
    paceQueue = slot.catch(() => undefined);
    return slot;
  };

  async function requestWithRetry<T>(
    url: string,
    extraHeaders: Record<string, string> | undefined,
    handleResponse: (response: Response) => Promise<T>,
  ): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      await pace();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let status: number | undefined;
      let retryAfterMs: number | null = null;
      try {
        const headers: Record<string, string> = { "User-Agent": userAgent, ...extraHeaders };
        const response = await fetcher(url, { headers, signal: controller.signal });
        status = response.status;
        if (!response.ok) {
          retryAfterMs =
            response.status === 429 || response.status === 503
              ? parseRetryAfterMs(response.headers?.get?.("retry-after") ?? null)
              : null;
          await response.body?.cancel?.().catch(() => undefined);
          const error = httpStatusError(`GET ${url} -> ${response.status}`, response.status);
          if (!isRetryableStatus(response.status)) {
            throw new NonRetryableHttpError(error.message, response.status);
          }
          throw error;
        }
        return await handleResponse(response);
      } catch (error: unknown) {
        if (error instanceof NonRetryableHttpError) {
          throw httpStatusError(error.message, error.status);
        }
        const delayMs = computeRetryDelayMs(retryDelayMs, attempt, retryAfterMs);
        if (status === 429 || status === 503) {
          nextRequestAt = Math.max(nextRequestAt, Date.now() + delayMs);
        }
        if (attempt >= retries) {
          throw error;
        }
        if (status !== 429 && status !== 503 && delayMs > 0) {
          await sleep(delayMs);
        }
      } finally {
        clearTimeout(timer);
      }
    }
  }

  return {
    get: async (url: string): Promise<Buffer> =>
      requestWithRetry(url, undefined, async (response) => Buffer.from(await response.arrayBuffer())),

    getRange: async (url: string, range: string): Promise<{ body: Buffer; totalBytes: number }> =>
      requestWithRetry(url, { Range: range }, async (response) => {
        if (response.status !== 206) {
          await response.body?.cancel?.().catch(() => undefined);
          throw new NonRetryableHttpError(
            `GET ${url} (${range}) -> expected 206 Partial Content, got ${response.status}`,
            response.status,
          );
        }
        const totalBytes = parseContentRangeTotal(response.headers?.get?.("content-range") ?? null);
        if (totalBytes === null) {
          await response.body?.cancel?.().catch(() => undefined);
          throw new NonRetryableHttpError(
            `GET ${url} (${range}) -> 206 response missing valid Content-Range total`,
            response.status,
          );
        }
        return {
          body: Buffer.from(await response.arrayBuffer()),
          totalBytes,
        };
      }),
  };
}
