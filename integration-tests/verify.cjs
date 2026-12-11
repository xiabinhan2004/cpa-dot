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
const managementKey = argument('management-key');
const timeout = Number(argument('timeout')) * 1000;
const log = argument('log');
const startDisabledWithoutAccount = process.argv.includes('--start-disabled-without-account');
const saveDisabledBeforeRestart = process.argv.includes('--save-disabled-before-restart');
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

function request(endpoint, body, options = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const token = options.token === undefined ? key : options.token;
    const req = http.request({ hostname: '127.0.0.1', port, path: endpoint,
      method: options.method || (data === null ? 'GET' : 'POST'),
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(data === null ? {} : {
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

async function managementRequest(endpoint, body, method) {
  return request(endpoint, body, {token: managementKey, method});
}

function normalizedPath(value) {
  return path.normalize(value).toLowerCase();
}

async function waitForSettings(expected) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    assert(processAlive() && ownsListener(), 'CPA stopped while reloading settings');
    const response = await managementRequest('/v0/management/plugins/dot/runtime');
    if (response.status === 200) {
      const runtime = JSON.parse(response.body);
      if (runtime.accepting && Object.entries(expected).every(([field, value]) => runtime[field] === value)) return runtime;
    }
    await delay(250);
  }
  throw new Error('Dot settings did not become active');
}

async function verifyManagement() {
  const page = await request('/v0/resource/plugins/dot/settings', undefined, {token: ''});
  assert(page.status === 200 && page.contentType.includes('text/html'), 'unauthenticated static settings page unavailable');
  assert(page.body.includes('Dot 账号设置') && !page.body.includes('fake-dot-access-token-integration'), 'settings page is not static');
  const licenses = await request('/v0/resource/plugins/dot/licenses', undefined, {token: ''});
  assert(licenses.status === 200 && licenses.contentType.includes('text/plain') && licenses.body.includes('CPA Dot license') && licenses.body.includes('Bundled Node.js license'), 'installed license resource unavailable');
  const locked = await request('/v0/management/plugins/dot/accounts', undefined, {token: ''});
  assert(locked.status === 401 || locked.status === 403, `account API did not require a management key: ${locked.status}`);
  const plugins = await managementRequest('/v0/management/plugins');
  assert(plugins.status === 200, `plugin list HTTP ${plugins.status}`);
  const dot = JSON.parse(plugins.body).plugins.find(item => item.id === 'dot');
  assert(dot?.registered && dot.menus.some(menu => menu.path === '/v0/resource/plugins/dot/settings'), 'Dot management menu not registered');
  let entries;
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const listed = await managementRequest('/v0/management/plugins/dot/accounts');
    assert(listed.status === 200, `account list HTTP ${listed.status}`);
    assert(!listed.body.includes('fake-dot-access-token-integration') && !listed.body.includes('wrong-fixture-token'), 'account list disclosed a token');
    entries = JSON.parse(listed.body).accounts;
    if (entries.some(item => item.name === 'auth.json') && entries.some(item => item.name === 'other-auth.json')) break;
    await delay(250);
  }
  const primary = entries.find(item => item.name === 'auth.json');
  const secondary = entries.find(item => item.name === 'other-auth.json');
  const disabled = entries.find(item => item.name === 'disabled-auth.json');
  assert(primary?.selectable && secondary?.selectable && disabled && !disabled.selectable, 'fixture account visibility or enabled state differs');
  assert(normalizedPath(primary.path) === normalizedPath(path.join(root, 'oauth', 'auth.json')), 'selected primary path differs');
  const runtimeResponse = await managementRequest('/v0/management/plugins/dot/runtime');
  assert(runtimeResponse.status === 200, 'Dot runtime unavailable');
  const initial = JSON.parse(runtimeResponse.body);
  assert(normalizedPath(initial.auth_path) === normalizedPath(primary.path), 'initial explicit account selection differs');
  const config = await managementRequest('/v0/management/plugins/dot/config');
  const savedBefore = JSON.parse(config.body);
  assert(config.status === 200 && savedBefore.auth_paths?.length === 2 && savedBefore.auth_index === 1, 'initial multi-account config missing');
  assert(initial.model_access_enabled === true, 'existing configuration did not default to enabled model access');
  const disableModels = async () => {
    const enabled = false;
    const patch = await managementRequest('/v0/management/plugins/dot/config', {model_access_enabled: enabled}, 'PATCH');
    assert(patch.status === 200, `model switch save HTTP ${patch.status}`);
    await waitForSettings({model_access_enabled: enabled});
    const persisted = JSON.parse((await managementRequest('/v0/management/plugins/dot/config')).body);
    assert(persisted.model_access_enabled === enabled && persisted.auth_paths?.length === 2 && persisted.auth_index === 1 && persisted.enabled === true && persisted.priority === 1,
      'model switch did not preserve account selection and plugin configuration');
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      const response = await request('/v1/models');
      const ids = JSON.parse(response.body).data?.map(model => model.id) || [];
      if (enabled ? models.every(model => ids.includes(model)) : models.every(model => !ids.includes(model))) return;
      await delay(250);
    }
    throw new Error(`Dot model visibility did not change to ${enabled}`);
  };
  const heldRequest = request('/v1/chat/completions', {model: 'dot/gpt-6.2-sol', stream: false,
    messages: [{role:'user', content:'fixture-hold'}]});
  const holdDeadline = Date.now() + 5000;
  while (!readEvents().some(event => event.type === 'execute' && event.tag === 'fixture-hold')) {
    assert(Date.now() < holdDeadline, 'held fixture did not reach the worker');
    await delay(25);
  }
  await disableModels();
  const interrupted = await heldRequest;
  assert(interrupted.status !== 200, 'in-flight request succeeded after the worker was stopped');
  const disabledPage = await request('/v0/resource/plugins/dot/settings', undefined, {token: ''});
  assert(disabledPage.status === 200, 'management page disappeared while model access was disabled');
  const count = readEvents().filter(event => event.type === 'execute').length;
  for (const endpoint of ['/v1/chat/completions', '/v1/responses']) {
    const body = {model: 'dot/gpt-6.2-sol', stream: false};
    if (endpoint.endsWith('completions')) body.messages = [{role:'user', content:'fixture-disabled'}];
    else body.input = 'fixture-disabled';
    const blocked = await request(endpoint, body);
    assert(blocked.status !== 200, `disabled model request unexpectedly succeeded: ${endpoint}`);
  }
  assert(readEvents().filter(event => event.type === 'execute').length === count, 'disabled request reached Dot worker');
  const settings = { worker_path: initial.worker_path, node_path: initial.node_path,
    auth_path: secondary.path, request_timeout_secs: 30 };
  const validate = await managementRequest('/v0/management/plugins/dot/validate', settings, 'POST');
  assert(validate.status === 200 && JSON.parse(validate.body).valid === true, `settings validation HTTP ${validate.status}`);
  for (const invalid of [{...settings, auth_path: disabled.path}, {...settings, request_timeout_secs: 0}, {...settings, auth_path: path.join(root, 'outside.json')}]) {
    const response = await managementRequest('/v0/management/plugins/dot/validate', invalid, 'POST');
    assert(response.status === 400, `invalid settings validation HTTP ${response.status}`);
  }
  const patch = await managementRequest('/v0/management/plugins/dot/config', {...settings, auth_paths: null, auth_index: null}, 'PATCH');
  assert(patch.status === 200, `settings save HTTP ${patch.status}`);
  await waitForSettings(settings);
  const saved = JSON.parse((await managementRequest('/v0/management/plugins/dot/config')).body);
  assert(saved.auth_path === secondary.path && saved.auth_paths === undefined && saved.auth_index === undefined && saved.enabled === true && saved.priority === 1 && saved.model_access_enabled === false,
    'account save did not preserve disabled model access and remove conflicting fields');
  const enabledAgain = await managementRequest('/v0/management/plugins/dot/config', {model_access_enabled: true}, 'PATCH');
  assert(enabledAgain.status === 200, 're-enabling model access failed');
  await waitForSettings({model_access_enabled: true, auth_path: secondary.path});
  const modelsDeadline = Date.now() + 15000;
  while (true) {
    const response = await request('/v1/models');
    const ids = JSON.parse(response.body).data?.map(model => model.id) || [];
    if (models.every(model => ids.includes(model))) break;
    assert(Date.now() < modelsDeadline, 'Dot models did not reappear after enabling access');
    await delay(250);
  }
  const switched = await request('/v1/chat/completions', {model: 'dot/gpt-6.2-sol', stream: false,
    messages: [{role: 'user', content: 'fixture-switch'}]});
  assert(switched.status === 200 && JSON.parse(switched.body).choices?.[0]?.message?.content === 'mock-ok-fixture-switch',
    `request after account switch failed: HTTP ${switched.status}`);
  const switchedEvent = readEvents().find(event => event.type === 'execute' && event.tag === 'fixture-switch');
  assert(switchedEvent?.valid && switchedEvent.credentialValid, 'worker did not receive the newly selected credential');
  results.management = {menu: true, anonymousPage: true, protectedApi: true, modelSwitch: true, accountSwitch: true, selectedCredentialUsed: true};
  process.stdout.write('Dot management: model disable/re-enable, validation, account switch and reload verified\n');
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

async function assertDevelopmentRuntime() {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    assert(processAlive(), 'owned CPA exited before runtime verification');
    let response;
    try {
      if (ownsListener()) response = await managementRequest('/v0/management/plugins/dot/runtime');
    } catch (error) {
      if (!processAlive()) throw error;
    }
    if (response?.status === 200) {
      const state = JSON.parse(response.body);
      if (state.accepting) {
        assert(state.bundled_node_available === false,
          'fake worker requires a development DLL built without DOT_EMBEDDED_NODE_GZ');
        assert(normalizedPath(state.worker_path) === normalizedPath(path.join(root, 'fixture', 'fake-worker.cjs')),
          'development DLL did not load the fake worker path');
        return;
      }
    }
    await delay(250);
  }
  throw new Error('Dot development runtime did not become ready');
}

async function verifyDisabledStartup() {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    assert(processAlive(), 'owned CPA exited during disabled startup');
    try {
      if (ownsListener()) {
        const response = await managementRequest('/v0/management/plugins/dot/runtime');
        if (response.status === 200) {
          const state = JSON.parse(response.body);
          if (state.accepting && state.model_access_enabled === false && state.auth_path === '') break;
        }
      }
    } catch (error) { if (!processAlive()) throw error; }
    await delay(250);
  }
  const initial = await managementRequest('/v0/management/plugins/dot/runtime');
  assert(initial.status === 200 && JSON.parse(initial.body).model_access_enabled === false && JSON.parse(initial.body).auth_path === '',
    'disabled startup did not retain empty account and switch state');
  const page = await request('/v0/resource/plugins/dot/settings', undefined, {token: ''});
  assert(page.status === 200, 'management page missing after disabled startup');
  const modelResponse = await request('/v1/models');
  assert(!JSON.parse(modelResponse.body).data?.some(model => model.id.startsWith('dot/')), 'disabled startup published Dot models');
  const saved = JSON.parse((await managementRequest('/v0/management/plugins/dot/config')).body);
  assert(saved.model_access_enabled === false && !saved.auth_path && !saved.auth_paths, 'disabled startup configuration differs');
  const patch = await managementRequest('/v0/management/plugins/dot/config', {model_access_enabled: true}, 'PATCH');
  assert(patch.status === 200, 'model switch failed without an account');
  await waitForSettings({model_access_enabled: true, auth_path: ''});
  const enabled = JSON.parse((await managementRequest('/v0/management/plugins/dot/config')).body);
  assert(enabled.model_access_enabled === true && !enabled.auth_path && !enabled.auth_paths, 'switch added an account unexpectedly');
  const blocked = await request('/v1/chat/completions', {model:'dot/gpt-6.2-sol', messages:[{role:'user',content:'fixture-no-account'}]});
  assert(blocked.status !== 200 && !readEvents().some(event => event.type === 'execute'), 'request without an account reached the worker');
  results.disabledStartup = true;
  process.stdout.write('Disabled startup and account-free model switch verified\n');
}

async function main() {
  await assertDevelopmentRuntime();
  if (startDisabledWithoutAccount) {
    await verifyDisabledStartup();
    results.success = true;
    return;
  }
  if (saveDisabledBeforeRestart) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      assert(processAlive(), 'owned CPA exited before startup');
      try { if (ownsListener() && (await managementRequest('/v0/management/plugins/dot/runtime')).status === 200) break; }
      catch (error) { if (!processAlive()) throw error; }
      await delay(250);
    }
    const patch = await managementRequest('/v0/management/plugins/dot/config', {model_access_enabled:false}, 'PATCH');
    assert(patch.status === 200, 'pre-restart switch save failed');
    await waitForSettings({model_access_enabled:false, auth_path:''});
    results.success = true;
    return;
  }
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
  await verifyManagement();
  results.success = true;
}

main().catch(error => {
  results.error = String(error.message || error);
  process.stderr.write(`Verification failed: ${results.error}\n`);
  process.exitCode = 1;
}).finally(() => {
  fs.writeFileSync(output, `${JSON.stringify(results, null, 2)}\n`, 'utf8');
});
