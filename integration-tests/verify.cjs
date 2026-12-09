'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function argument(name) {
  const i = process.argv.indexOf(`--${name}`);
  if (i < 0 || i + 1 >= process.argv.length) throw new Error(`missing argument ${name}`);
  return process.argv[i + 1];
}
const root = argument('root');
const pid = Number(argument('pid'));
const port = Number(argument('port'));
const key = argument('key');
const timeout = Number(argument('timeout')) * 1000;
const log = argument('log');
const records = path.join(root, 'worker-events.jsonl');
const output = path.join(root, 'verification.json');
const models = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra', 'gpt-6.1-sol',
  'gpt-6-sol', 'gpt-6-luna', 'gpt-6-astra', 'gpt-5.6-luna'].map(value => `dot/${value}`);
const results = { success: false, cases: [] };

function assert(value, message) {
  if (!value) throw new Error(message);
}
function delay(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function processAlive() {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function ownsListener() {
  const exe = path.join(process.env.SystemRoot, 'system32', 'netstat.exe');
  const text = execFileSync(exe, ['-ano', '-p', 'TCP'], { encoding: 'utf8', timeout: 5000 });
  const rows = text.split(/\r?\n/).map(line => line.trim().split(/\s+/));
  return rows.some(row => row.length >= 5 && row[0] === 'TCP' &&
    row[1] === `127.0.0.1:${port}` && row[3] === 'LISTENING' && Number(row[4]) === pid);
}

function request(endpoint, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ hostname: '127.0.0.1', port, path: endpoint,
      method: data === null ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${key}`, ...(data === null ? {} : {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }) },
      timeout: 15000 }, res => {
      const chunks = [];
      let bytes = 0;
      res.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) return req.destroy(new Error('response exceeded size limit'));
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode, contentType: res.headers['content-type'] || '',
        body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

function readEvents() {
  if (!fs.existsSync(records)) return [];
  const text = fs.readFileSync(records, 'utf8');
  assert(!text || text.endsWith('\n'), 'worker event file has a partial record');
  return text.split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function verifyEvents(events, expected) {
  const executions = events.filter(event => event.type === 'execute');
  assert(executions.length === expected.length, `expected ${expected.length} executions, got ${executions.length}`);
  for (let index = 0; index < expected.length; index++) {
    const item = expected[index];
    const event = executions[index];
    assert(event.valid === true && event.credentialValid === true && event.callbackIdPresent === true,
      `${item.name}: invalid worker execute fixture`);
    assert(event.protocol === item.protocol && event.stream === item.stream &&
      event.model === 'gpt-6.2-sol' && event.tag === `fixture-${item.name}`, `${item.name}: worker fields differ`);
    assert(executions.filter(other => other.id === event.id).length === 1, `${item.name}: duplicate worker ID`);
    const own = events.filter(entry => entry.id === event.id);
    const expectedChunks = 2;
    assert(own[0]?.type === 'execute', `${item.name}: execute is not first`);
    for (let n = 1; n <= expectedChunks; n++) {
      const chunk = own[1 + (n - 1) * 2];
      const ack = own[2 + (n - 1) * 2];
      assert(chunk?.type === 'chunk' && chunk.index === n && ack?.type === 'ack' && ack.valid === true,
        `${item.name}: invalid chunk/ack sequence ${n}`);
    }
    assert(own[1 + expectedChunks * 2]?.type === 'end', `${item.name}: worker did not end`);
    assert(own.slice(2 + expectedChunks * 2).every(entry => entry.type === 'cancel' && !entry.existed),
      `${item.name}: unexpected events after end`);
  }
  assert(!events.some(event => event.type === 'invalid-json' || event.type === 'invalid-message'),
    'worker received an invalid IPC message');
}

function validateResponse(item, response) {
  assert(response.status === 200, `${item.name}: HTTP ${response.status}`);
  const marker = `mock-ok-fixture-${item.name}`;
  if (!item.stream) {
    assert(response.contentType.includes('application/json'), `${item.name}: non-JSON content type`);
    const data = JSON.parse(response.body);
    if (item.protocol === 'chat') {
      assert(data.object === 'chat.completion' && data.choices?.[0]?.message?.content === marker,
        `${item.name}: invalid chat completion`);
    } else {
      assert(data.object === 'response' && data.output?.[0]?.content?.[0]?.text === marker,
        `${item.name}: invalid response object`);
    }
    return;
  }
  assert(response.contentType.includes('text/event-stream'), `${item.name}: non-SSE content type`);
  const frames = response.body.split(/\r?\n\r?\n/).map(frame => {
    const line = frame.split(/\r?\n/).find(value => value.startsWith('data:'));
    return line ? line.slice(5).trim() : '';
  }).filter(Boolean);
  const decoded = frames.filter(frame => frame !== '[DONE]').map(frame => JSON.parse(frame));
  if (item.protocol === 'chat') {
    assert(decoded.some(value => value.object === 'chat.completion.chunk' && value.choices?.[0]?.delta?.content === marker),
      `${item.name}: missing chat delta`);
    assert(decoded.some(value => value.choices?.[0]?.finish_reason === 'stop') && frames.includes('[DONE]'),
      `${item.name}: missing chat completion marker`);
  } else {
    assert(decoded.some(value => value.type === 'response.output_text.delta' && value.delta === marker),
      `${item.name}: missing response delta`);
    assert(decoded.some(value => value.type === 'response.completed' && value.response?.status === 'completed'),
      `${item.name}: missing completed event`);
  }
}

async function main() {
  const deadline = Date.now() + timeout;
  let modelIds;
  while (Date.now() < deadline) {
    assert(processAlive(), 'owned CPA exited before becoming ready');
    if (ownsListener()) {
      try {
        const response = await request('/v1/models');
        if (response.status === 200) {
          const data = JSON.parse(response.body);
          modelIds = data.data?.map(model => model.id);
          if (Array.isArray(modelIds) && models.every(model => modelIds.includes(model))) break;
        }
      } catch (error) {
        if (!processAlive()) throw error;
      }
    }
    await delay(250);
  }
  assert(Array.isArray(modelIds) && models.every(model => modelIds.includes(model)), 'CPA or Dot models did not become ready');
  assert(ownsListener(), 'listener is not owned by the copied CPA process');
  assert(fs.existsSync(log), 'CPA startup output file is missing');
  const logText = fs.readFileSync(log, 'utf8');
  assert(logText.split(/\r?\n/).some(line => line.includes('pluginhost: plugin loaded') && /plugin_id=dot\b/.test(line)),
    'CPA startup output does not confirm that the Dot native DLL loaded');
  results.dotModels = models;

  const cases = [];
  for (const protocol of ['chat', 'responses']) {
    for (const stream of [false, true]) {
      const name = `${protocol}-${stream ? 'stream' : 'nonstream'}`;
      const body = { model: 'dot/gpt-6.2-sol', stream };
      if (protocol === 'chat') body.messages = [{ role: 'user', content: `fixture-${name}` }];
      else body.input = `fixture-${name}`;
      cases.push({ name, protocol, stream, body,
        endpoint: protocol === 'chat' ? '/v1/chat/completions' : '/v1/responses' });
    }
  }
  const failures = [];
  for (const [index, item] of cases.entries()) {
    assert(processAlive() && ownsListener(), `${item.name}: CPA listener ownership changed`);
    const response = await request(item.endpoint, item.body);
    fs.writeFileSync(path.join(root, `response-${item.name}.txt`), response.body, 'utf8');
    let failure;
    try { validateResponse(item, response); } catch (error) { failure = error.message; }
    const eventDeadline = Date.now() + 3000;
    while (!readEvents().some(event => event.type === 'end' &&
      readEvents().some(exec => exec.type === 'execute' && exec.id === event.id && exec.tag === `fixture-${item.name}`))) {
      assert(Date.now() < eventDeadline, `${item.name}: worker end event timed out`);
      await delay(25);
    }
    verifyEvents(readEvents(), cases.slice(0, index + 1));
    results.cases.push({ name: item.name, status: response.status, ...(failure ? { error: failure } : {}) });
    if (failure) failures.push(`${item.name}: ${failure}`);
    process.stdout.write(`${item.name}: HTTP ${response.status}, IPC verified${failure ? ', response invalid' : ''}\n`);
  }

  const before = readEvents().filter(event => event.type === 'execute').length;
  for (const endpoint of ['/v1/chat/completions', '/v1/responses']) {
    assert(processAlive() && ownsListener(), 'CPA listener ownership changed');
    const body = { model: 'gpt-6.2-sol', stream: false };
    if (endpoint.endsWith('completions')) body.messages = [{ role: 'user', content: 'fixture-non-dot' }];
    else body.input = 'fixture-non-dot';
    const response = await request(endpoint, body);
    await delay(100);
    assert(response.status !== 200, `${endpoint}: unprefixed model unexpectedly succeeded`);
    assert(readEvents().filter(event => event.type === 'execute').length === before,
      `${endpoint}: unprefixed model reached Dot worker`);
    results.cases.push({ name: `non-dot-${endpoint}`, status: response.status });
  }
  verifyEvents(readEvents(), cases);
  assert(failures.length === 0, failures.join('; '));
  results.success = true;
}

main().catch(error => {
  results.error = String(error.message || error);
  process.stderr.write(`Verification failed: ${results.error}\n`);
  process.exitCode = 1;
}).finally(() => {
  fs.writeFileSync(output, `${JSON.stringify(results, null, 2)}\n`, 'utf8');
});
