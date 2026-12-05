import { describe, expect, it } from 'vitest';
import { sendWithRetry } from '../src/pages/room-send';

const answer = (status: number) => new Response('{}', { status });
const noWait = { sleep: async () => {} };

describe('sending a command room message', () => {
  it('a send that answers is made once', async () => {
    let tries = 0;
    const response = await sendWithRetry(async () => { tries += 1; return answer(200); }, noWait);
    expect(response.status).toBe(200);
    expect(tries).toBe(1);
  });

  it('a send that gets no answer is given up after its time limit and made again', async () => {
    // The server is being replaced by a deploy: the first request never answers, the next one lands.
    let tries = 0;
    const response = await sendWithRetry((signal) => {
      tries += 1;
      if (tries > 1) return Promise.resolve(answer(200));
      return new Promise<Response>((_, fail) => { signal.addEventListener('abort', () => fail(new DOMException('aborted', 'AbortError'))); });
    }, { ...noWait, timeoutMs: 10 });
    expect(response.status).toBe(200);
    expect(tries).toBe(2);
  });

  it('a network failure or a gateway error is tried again, with a pause before each', async () => {
    const paused: number[] = [];
    let tries = 0;
    const response = await sendWithRetry(async () => {
      tries += 1;
      if (tries === 1) throw new TypeError('Failed to fetch');
      return answer(tries === 2 ? 503 : 200);
    }, { sleep: async (ms) => { paused.push(ms); }, waits: [700, 1_500] });
    expect(response.status).toBe(200);
    expect(tries).toBe(3);
    expect(paused).toEqual([700, 1_500]);
  });

  it('a refusal is not tried again: the person is told at once', async () => {
    let tries = 0;
    const response = await sendWithRetry(async () => { tries += 1; return answer(403); }, noWait);
    expect(response.status).toBe(403);
    expect(tries).toBe(1);
  });

  it('gives up after three tries: the last answer or the last failure goes back to the caller', async () => {
    let tries = 0;
    const down = await sendWithRetry(async () => { tries += 1; return answer(503); }, noWait);
    expect(down.status).toBe(503);
    expect(tries).toBe(3);
    tries = 0;
    await expect(sendWithRetry(async () => { tries += 1; throw new TypeError('Failed to fetch'); }, noWait)).rejects.toThrow('Failed to fetch');
    expect(tries).toBe(3);
  });
});
