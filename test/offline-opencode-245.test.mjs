import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ai, MediaPart } from '@opencode/ai-host';
import { createHostOfflineModel } from '../dist/offline-opencode.js';
import { OfflineInferenceError } from '../dist/offline-error.js';

test('OpenCode 2.4.6 streams a declared tool call through the model API', async () => {
  let body;
  const model = createHostOfflineModel({
    provider: 'synthetic', model: 'model', requestId: 'request',
    textSemantics: 'delta', usageSemantics: 'single-report',
    transport: async function* (request) {
      body = JSON.parse(request);
      yield new TextEncoder().encode(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ functionCall: { id: 'call-1', name: 'probe', args: { value: 'ok' } } }] }, finishReason: 'STOP' }] } })}\n\n`);
    },
  });
  const events = [];
  assert.equal(model.api.metadataKey, 'offlineInference');
  for await (const event of ai.stream({ model, prompt: 'probe', tools: [{ name: 'probe', description: 'probe', inputSchema: { type: 'object', properties: { value: { type: 'string' } } } }] })) events.push(event);
  assert.equal(body.request.tools[0].functionDeclarations[0].name, 'probe');
  assert.deepEqual(events.find(event => event.type === 'tool-call')?.input, { value: 'ok' });
});

test('OpenCode 2.4.6 retains tool signatures in the selected metadata namespace', async () => {
  const requests = [];
  const model = createHostOfflineModel({
    provider: 'synthetic', model: 'model', requestId: 'request',
    textSemantics: 'delta', usageSemantics: 'single-report',
    transport: async function* (body) {
      requests.push(JSON.parse(body));
      const parts = requests.length === 1
        ? [{ functionCall: { id: 'call-1', name: 'probe', args: {} }, thoughtSignature: 'c2ln' }]
        : [{ text: 'done' }];
      yield new TextEncoder().encode(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts }, finishReason: 'STOP' }] } })}\n\n`);
    },
  });
  const tools = [{ name: 'probe', description: 'synthetic', inputSchema: { type: 'object' } }];
  const events = [];
  for await (const event of ai.stream({ model, prompt: 'synthetic', tools })) events.push(event);
  const call = events.find(event => event.type === 'tool-call');
  const key = model.api.metadataKey ?? model.provider;
  const native = call.native?.[key];
  assert.deepEqual(native, { thoughtSignature: 'c2ln' });
  await ai.generate({ model, tools, messages: [
    { role: 'user', content: 'synthetic' },
    { role: 'assistant', content: [{ type: 'tool-call', id: call.id, name: call.name, input: call.input, native: { [key]: native } }] },
    { role: 'tool', content: [{ type: 'tool-result', id: call.id, name: call.name, result: { type: 'text', value: 'ok' } }] },
  ] });
  assert.equal(requests[1].request.contents[1].parts[0].thoughtSignature, 'c2ln');
});

test('OpenCode 2.4.6 rejects a tool call not declared in the current request', async () => {
  const model = createHostOfflineModel({
    provider: 'synthetic', model: 'model', requestId: 'request',
    textSemantics: 'delta', usageSemantics: 'single-report',
    transport: async function* () {
      yield new TextEncoder().encode(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ functionCall: { id: 'call-1', name: 'undeclared', args: {} } }] }, finishReason: 'STOP' }] } })}\n\n`);
    },
  });
  const events = [];
  await assert.rejects(async () => {
    for await (const event of ai.stream({ model, prompt: 'synthetic', tools: [{ name: 'probe', description: 'synthetic', inputSchema: { type: 'object' } }] })) events.push(event);
  });
  assert.equal(events.some(event => event.type === 'tool-call'), false);
});

test('OpenCode 2.4.6 maps inference failures to typed, sanitized errors', async () => {
  for (const [stage, reason] of [['http_400', 'InvalidRequest'], ['http_429_quota', 'QuotaExceeded'], ['http_429_rate', 'RateLimit'], ['http_5xx', 'ProviderInternal']]) {
    const model = createHostOfflineModel({
      provider: 'synthetic', model: 'model', requestId: 'request',
      textSemantics: 'delta', usageSemantics: 'single-report',
      transport: async function* () { throw new OfflineInferenceError('remote', stage); },
    });
    await assert.rejects(ai.generate({ model, prompt: 'synthetic' }), error =>
      error.reason?._tag === reason && error.message.includes(`offline_stage=${stage}`));
  }
});

test('OpenCode 2.4.6 names unexpected adapter failures without exposing their messages', async () => {
  const model = createHostOfflineModel({
    provider: 'synthetic', model: 'model', requestId: () => { throw new TypeError('PRIVATE'); },
    textSemantics: 'delta', usageSemantics: 'single-report',
    transport: async function* () {},
  });
  await assert.rejects(ai.generate({ model, prompt: 'synthetic' }), error =>
    error.message.includes('offline_stage=native_output') && error.message.includes('offline_detail=TypeError') && !error.message.includes('PRIVATE'));
});

test('OpenCode 2.4.6 accepts protobuf trailers that omit an empty response', async () => {
  const model = createHostOfflineModel({
    provider: 'synthetic', model: 'model', requestId: 'request',
    textSemantics: 'delta', usageSemantics: 'cumulative-snapshot',
    transport: async function* () {
      yield new TextEncoder().encode(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] } })}\n\n`);
      yield new TextEncoder().encode(`data: ${JSON.stringify({ traceId: 'trace', metadata: {} })}\n\n`);
    },
  });
  assert.equal(await ai.text({ model, prompt: 'synthetic' }), 'OK');
});

test('OpenCode 2.4.6 closes transport when a stream consumer stops', async () => {
  let closed = false, signal;
  const model = createHostOfflineModel({
    provider: 'synthetic', model: 'model', requestId: 'request',
    textSemantics: 'delta', usageSemantics: 'single-report',
    transport: async function* (_body, currentSignal) {
      signal = currentSignal;
      try {
        yield new TextEncoder().encode(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'STOP' }] } })}\n\n`);
      } finally { closed = true; }
    },
  });
  for await (const event of ai.stream({ model, prompt: 'synthetic' })) if (event.type === 'text-delta') break;
  assert.equal(signal.aborted, true);
  assert.equal(closed, true);
});

const pixel = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const image = (bytes = pixel, mediaType = 'image/png') => MediaPart.make(new Uint8Array(bytes), { mediaType });

async function sentParts(content) {
  let body;
  const model = createHostOfflineModel({
    provider: 'synthetic', model: 'model', requestId: 'request', textSemantics: 'delta', usageSemantics: 'single-report',
    transport: async function* (request) {
      body = JSON.parse(request);
      yield new TextEncoder().encode(`data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] } })}\n\n`);
    },
  });
  await ai.generate({ model, messages: content.map(parts => ({ role: 'user', content: parts })) });
  return body.request.contents.flatMap(entry => entry.parts);
}

test('OpenCode 2.4.6 sends attached images inline', async () => {
  const parts = await sentParts([[{ type: 'text', text: 'look' }, image()]]);
  assert.deepEqual(parts[1], { inlineData: { mimeType: 'image/png', data: pixel.toString('base64') } });
});

test('OpenCode 2.4.6 keeps only the most recent images and replaces the rest with a notice', async () => {
  const parts = await sentParts(Array.from({ length: 10 }, () => [image()]));
  assert.equal(parts.filter(part => part.inlineData).length, 8);
  assert.equal(parts.filter(part => part.text?.startsWith('[Image omitted')).length, 2);
  assert.match(parts[0].text, /^\[Image omitted/);
});

test('OpenCode 2.4.6 replaces oversized and non-image media with a notice instead of failing the session', async () => {
  const parts = await sentParts([[image(Buffer.alloc(5 * 1_048_576)), image(pixel, 'application/pdf')]]);
  assert.equal(parts.filter(part => part.inlineData).length, 0);
  assert.equal(parts.filter(part => part.text?.startsWith('[Image omitted')).length, 2);
});
