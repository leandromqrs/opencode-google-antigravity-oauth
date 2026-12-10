import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const run = promisify(execFile);
const root = new URL('../', import.meta.url);
const installed = (() => {
  try { execFileSync('opencode', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

async function session(driverSource, inspect, attachment) {
  const directory = await mkdtemp(join(tmpdir(), 'antigravity-session-'));
  try {
    const plugin = join(directory, 'plugin');
    const config = join(directory, 'config');
    await mkdir(plugin);
    await mkdir(join(config, 'opencode'), { recursive: true });
    await writeFile(join(directory, 'subject.txt'), 'synthetic\n');
    if (attachment) await writeFile(join(directory, 'attachment.png'), attachment);
    const driver = pathToFileURL(join(plugin, 'driver.mjs')).href;
    await writeFile(join(plugin, 'package.json'), JSON.stringify({ name: 'session-fixture', type: 'module', exports: './server.mjs' }));
    await writeFile(join(plugin, 'server.mjs'), `
      import { Plugin, Provider, Model } from '@opencode/plugin';
      export default Plugin.define({
        id: 'session-fixture',
        async setup(ctx) {
          const id = Provider.ID.make('fixture');
          const model = { ...Model.Info.default(id, Model.ID.make('fixture')), name: 'Fixture', package: ${JSON.stringify(driver)}, capabilities: { ...Model.Info.default(id, Model.ID.make('fixture')).capabilities, input: ['text', 'image'] } };
          await ctx.provider.transform(editor => editor.add({
            info: { ...Provider.Info.empty(id), name: 'Fixture', activation: 'enabled', package: ${JSON.stringify(driver)} },
            models: [model],
          }));
        },
      });
    `);
    await writeFile(join(plugin, 'driver.mjs'), `
      import { appendFileSync, readFileSync } from 'node:fs';
      import { createHostOfflineModel } from ${JSON.stringify(new URL('dist/offline-opencode.js', root).href)};
      import { createHTTP } from ${JSON.stringify(new URL('dist/configured-security.js', root).href)};
      import { OfflineInferenceError } from ${JSON.stringify(new URL('dist/offline-error.js', root).href)};
      const directory = ${JSON.stringify(directory)};
      const reply = parts => new TextEncoder().encode('data: ' + JSON.stringify({ response: { candidates: [{ content: { parts }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 1, totalTokenCount: 2 } } }) + '\\n\\n');
      const record = body => appendFileSync(directory + '/requests.jsonl', body + '\\n');
      const recorded = () => readFileSync(directory + '/requests.jsonl', 'utf8').trim().split('\\n').map(JSON.parse);
      ${driverSource}
      export function model(id) {
        return createHostOfflineModel({
          provider: 'fixture', model: id, requestId: () => 'fixture',
          textSemantics: 'delta', usageSemantics: 'single-report', transport,
        });
      }
    `);
    await writeFile(join(config, 'opencode', 'opencode.json'), JSON.stringify({ plugins: [plugin] }));
    const result = await run('opencode', ['--standalone', 'run', '--auto', '--archived', '--format', 'json', '-m', 'fixture/fixture', ...(attachment ? ['-f', join(directory, 'attachment.png')] : []), 'test'],
      { cwd: directory, env: { ...process.env, XDG_CONFIG_HOME: config, XDG_DATA_HOME: join(directory, 'data'), XDG_STATE_HOME: join(directory, 'state'), XDG_CACHE_HOME: join(directory, 'cache') }, timeout: 90_000, maxBuffer: 4_000_000 })
      .catch(error => error);
    const events = result.stdout.trim().split('\n').map(line => JSON.parse(line));
    const requests = async () => (await readFile(join(directory, 'requests.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).request);
    await inspect({ events, errors: events.filter(event => event.type === 'error'), requests, stdout: result.stdout });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const options = { timeout: 120_000, skip: !installed && 'opencode is not installed' };

test('OpenCode session replays signed history after a tool call', options, () => session(`
  async function* transport(body) {
    record(body);
    const { request } = JSON.parse(body);
    const declared = request.tools?.[0]?.functionDeclarations?.some(tool => tool.name === 'read');
    const replayed = request.contents.some(content => content.parts.some(part => part.functionResponse));
    yield reply(declared && !replayed
      ? [{ text: 'reading', thoughtSignature: 'dGV4dA==' }, { functionCall: { id: 'call-1', name: 'read', args: { path: directory + '/subject.txt' } }, thoughtSignature: 'Y2FsbA==' }]
      : [{ text: 'done' }]);
  }
`, async ({ errors, requests, stdout }) => {
  assert.deepEqual(errors, []);
  const history = (await requests()).flatMap(request => request.contents.filter(content => content.role === 'model').flatMap(content => content.parts));
  assert.equal(history.find(part => part.functionCall)?.thoughtSignature, 'Y2FsbA==', stdout);
  assert.equal(history.find(part => part.text === 'reading')?.thoughtSignature, 'dGV4dA==', stdout);
}));

test('OpenCode session retries a lost connection on its own', options, () => session(`
  async function* transport(body) {
    const conversation = Boolean(JSON.parse(body).request.tools);
    if (conversation) record(body);
    if (conversation && recorded().length === 1) throw new OfflineInferenceError('transport', 'transport');
    yield reply([{ text: 'done' }]);
  }
`, async ({ errors, requests, stdout }) => {
  assert.deepEqual(errors, [], stdout);
  assert.equal((await requests()).length, 2);
}));

test('OpenCode session shows the quota error and reset delay', options, () => session(`
  const http = createHTTP(async () => Response.json({ error: { details: [
    { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'QUOTA_EXHAUSTED', metadata: { quotaResetDelay: '3723s' } },
  ] } }, { status: 429 }));
  const transport = (body, signal) => http.stream('https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse', body, 'fixture', signal);
`, async ({ errors, stdout }) => {
  assert.equal(errors.length, 1, stdout);
  assert.equal(errors[0].error.type, 'provider.quota');
  assert.match(errors[0].error.message, /quota exhausted.*resets in 1h 3m/);
}));

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

test('OpenCode session sends an attached image inline', options, () => session(`
  async function* transport(body) {
    if (JSON.parse(body).request.tools) record(body);
    yield reply([{ text: 'done' }]);
  }
`, async ({ errors, requests, stdout }) => {
  assert.deepEqual(errors, [], stdout);
  const images = (await requests()).flatMap(request => request.contents.flatMap(content => content.parts.filter(part => part.inlineData)));
  assert.equal(images.length, 1, stdout);
  assert.deepEqual(images[0].inlineData, { mimeType: 'image/png', data: png.toString('base64') });
}, png));
