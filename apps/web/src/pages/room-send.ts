/**
 * Sending a command room message so that it either lands or comes back to its author.
 *
 * A request that never answers (the server being replaced by a deploy, a dropped connection) used to leave the
 * message showing as "sending" for ever: no error, no draft given back, nothing on the server. Each try now has a
 * time limit, and a try that timed out, failed on the network or met a gateway error is made again. That is safe:
 * the message carries its clientMessageId, so the server keeps it once however many tries reach it.
 */

/** How long one try may take. Posting answers quickly: Super Agent's own reading happens after the reply. */
export const SEND_TIMEOUT_MS = 20_000;
/** The pauses before the second and third tries. */
export const SEND_RETRY_WAITS_MS = [700, 1_500];

/** The server was not there to take it (being replaced, or its gateway timed out): worth another try. */
const retryable = (status: number) => status === 502 || status === 503 || status === 504;

/**
 * Calls `send` until it answers, at most once more per wait. Returns the answer, which may still be a refusal
 * (the caller reads `ok`); throws when every try timed out or failed on the network.
 */
export async function sendWithRetry(
  send: (signal: AbortSignal) => Promise<Response>,
  { timeoutMs = SEND_TIMEOUT_MS, waits = SEND_RETRY_WAITS_MS, sleep = (ms: number) => new Promise<void>((done) => { setTimeout(done, ms); }) }: {
    timeoutMs?: number; waits?: readonly number[]; sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    const last = attempt >= waits.length;
    const limit = new AbortController();
    const timer = setTimeout(() => limit.abort(), timeoutMs);
    try {
      const response = await send(limit.signal);
      if (last || !retryable(response.status)) return response;
    } catch (error) {
      if (last) throw error;
    } finally {
      clearTimeout(timer);
    }
    await sleep(waits[attempt]!);
  }
}
