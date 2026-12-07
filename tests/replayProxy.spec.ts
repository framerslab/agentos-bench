/**
 * @file replayProxy.spec.ts
 * @description The replay proxy records each forwarded chat request with what came back: whether the provider
 * answered it, and the reply's text, from a JSON answer or an event stream. The delivered-evidence record reads the
 * request whose reply is the answer, never an earlier or a refused one.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { responseText, startReplayProxy, type ReplayProxy } from '../src/drivers/replayProxy.js';
import { startOpenAiStub, type OpenAiStub } from './helpers/openaiStub.js';

describe('the replay proxy records each forwarded exchange', () => {
  let stub: OpenAiStub;
  let proxy: ReplayProxy;
  let calls = 0;

  beforeEach(async () => {
    calls = 0;
    stub = await startOpenAiStub(() => 'The 7:15 ferry.', {
      // The first forwarded request is refused, as a provider's transient error would be.
      error: () => (calls++ === 0 ? { status: 500, code: 'server_error', message: 'try again' } : undefined),
    });
    proxy = await startReplayProxy({ upstreamBaseUrl: stub.url, upstreamApiKey: 'stub-upstream-key' });
  });
  afterEach(async () => {
    await proxy.close();
    await stub.close();
  });

  const post = (key: string, body: unknown) =>
    fetch(`${proxy.url}/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('keeps the body, whether it was answered, its status, its usage and the reply, for a JSON answer and a stream', async () => {
    const script = proxy.script('case-key');
    script.reply('Noted.');
    // A filing request is answered by the script and is not an exchange.
    await (await post('case-key', { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'filed turn' }] })).text();
    script.forward();
    const first = { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'first try' }] };
    const second = { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'second try' }] };
    const third = { model: 'gpt-4o-mini', stream: true, messages: [{ role: 'user', content: 'streamed' }] };
    expect((await post('case-key', first)).status).toBe(500);
    expect((await post('case-key', second)).status).toBe(200);
    await (await post('case-key', third)).text();
    // Each attempt's status and the usage its response reported (none for the refused one), JSON and stream alike.
    const used = { promptTokens: 40, completionTokens: 5 };
    expect(script.forwardedExchanges()).toEqual([
      { body: JSON.stringify(first), ok: false, status: 500, usage: null, reply: null },
      { body: JSON.stringify(second), ok: true, status: 200, usage: used, reply: 'The 7:15 ferry.' },
      { body: JSON.stringify(third), ok: true, status: 200, usage: used, reply: 'The 7:15 ferry.' },
    ]);
    script.done();
  });
});

describe('responseText', () => {
  it("reads a JSON answer's message, a stream's deltas joined, and null for anything else", () => {
    const json = Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'An oat flat white.' } }] }));
    expect(responseText(json, 'application/json')).toBe('An oat flat white.');
    const stream = Buffer.from(
      [
        `data: ${JSON.stringify({ choices: [{ delta: { role: 'assistant', content: 'An oat ' } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'flat white.' } }] })}`,
        'data: [DONE]',
      ].join('\n\n'),
    );
    expect(responseText(stream, 'text/event-stream')).toBe('An oat flat white.');
    expect(responseText(Buffer.from('not json'), 'application/json')).toBeNull();
    expect(responseText(Buffer.from(JSON.stringify({ choices: [{ message: { tool_calls: [] } }] })), 'application/json')).toBeNull();
  });
});
