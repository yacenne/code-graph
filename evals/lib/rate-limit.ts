function extractRetryDelayMs(err: unknown): number | null {
  const msg = err instanceof Error ? err.message : String(err);
  const match = msg.match(/"retryDelay"\s*:\s*"(\d+)s"/i) ??
    msg.match(/retry in (\d+(?:\.\d+)?)s/i);
  if (!match) return null;
  const seconds = Number.parseFloat(match[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return Math.ceil(seconds * 1000) + 750;
}

function isRateLimitError(err: unknown): boolean {
  if (typeof err === "object" && err !== null && "status" in err) {
    if ((err as { status?: unknown }).status === 429) return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED");
}

/**
 * Retries transient Gemini 429 rate-limit responses in batch evaluation scripts,
 * honoring the API's suggested retry delay.
 */
export async function callWithRateLimitRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 6
): Promise<T> {
  let attempt = 0;
  while (true) {
    attempt++;
    try {
      return await fn();
    } catch (err) {
      if (!isRateLimitError(err) || attempt >= maxAttempts) {
        throw err;
      }
      const delayMs = extractRetryDelayMs(err) ?? Math.min(60_000, attempt * 6_000);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}
