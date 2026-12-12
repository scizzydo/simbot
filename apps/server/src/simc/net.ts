export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type NetDeps = {
  fetch: Fetch;
  /** Injected so tests don't wait out backoff. */
  sleep?: (ms: number) => Promise<void>;
};

const MAX_ATTEMPTS = 3;
/** Wait before retry n (1-based): 1 s, then 4 s, then 16 s should the attempts ever grow. */
const BACKOFF_MS = [1000, 4000, 16_000] as const;
const MAX_RETRY_AFTER_MS = 60_000;

export class FetchError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "FetchError";
  }
}

export function retryAfterMs(res: Response): number | undefined {
  const seconds = Number(res.headers.get("retry-after"));
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
    : undefined;
}

/** Network errors, 5xx and 429 get 3 tries with backoff. Anything else fails at once. */
export function createRetry(sleep: (ms: number) => Promise<void>) {
  return async function withRetry<T>(what: string, run: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await run();
      } catch (err) {
        const retryable = err instanceof FetchError ? err.retryable : true;
        if (!retryable || attempt >= MAX_ATTEMPTS) {
          const reason = err instanceof Error ? err.message : String(err);
          throw new Error(`${what} failed after ${attempt} attempt(s): ${reason}`, { cause: err });
        }
        const wait = err instanceof FetchError ? err.retryAfterMs : undefined;
        await sleep(wait ?? BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length) - 1] ?? 16_000);
      }
    }
  };
}
