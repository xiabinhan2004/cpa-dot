'use strict';

const fs = require('node:fs');
const readline = require('node:readline');

const recordPath = process.env.DOT_TEST_RECORD_PATH;
const pending = new Map();
const fixtures = {
  accessToken: 'fake-dot-access-token-integration',
  accountId: 'fake-dot-account-integration',
};

function record(value) {
  if (recordPath) fs.appendFileSync(recordPath, `${JSON.stringify(value)}\n`, 'utf8');
}

function send(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function fixtureTag(body, protocol) {
  const content = protocol === 'chat' ? body?.messages?.[0]?.content : body?.input;
  return typeof content === 'string' && /^fixture-(?:(?:chat|responses)-(?:nonstream|stream)|switch|hold)$/.test(content)
    ? content
    : null;
}

function payloads(protocol, stream, model, tag) {
  const text = `mock-ok-${tag}`;
  if (protocol === 'chat') {
    if (!stream) {
      const value = { id: 'chatcmpl-fixture', object: 'chat.completion', created: 1, model,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
      return [JSON.stringify(value)];
    }
    // CPA wraps each chat executor chunk in its own `data:` frame, so a chunk is bare JSON and
    // the trailing [DONE] marker belongs to CPA rather than the executor.
    const chunk = (delta, finish) => JSON.stringify({ id: 'chatcmpl-fixture',
      object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta, finish_reason: finish }] });
    return [chunk({ role: 'assistant', content: text }, null), chunk({}, 'stop')];
  }
  const response = { id: 'resp_fixture', object: 'response', created_at: 1, status: 'completed', model,
    output: [{ id: 'msg_fixture', type: 'message', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }] }],
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
  if (!stream) return [JSON.stringify(response)];
  const event = (type, fields) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
  return [event('response.output_text.delta', { item_id: 'msg_fixture', output_index: 0, content_index: 0, delta: text }),
    event('response.completed', { response })];
}

function next(id) {
  const state = pending.get(id);
  if (!state) return;
  if (state.index === state.chunks.length) {
    pending.delete(id);
    record({ type: 'end', id });
    send({ type: 'end', id });
    return;
  }
  const data = Buffer.from(state.chunks[state.index++], 'utf8').toString('base64');
  state.awaitingAck = true;
  record({ type: 'chunk', id, index: state.index });
  send({ type: 'chunk', id, data });
}

function execute(message) {
  const { id, protocol, stream, model, body, credential, callbackId } = message;
  const tag = fixtureTag(body, protocol);
  const credentialValid = credential?.accessToken === (tag === 'fixture-switch' ? 'wrong-fixture-token' : fixtures.accessToken) &&
    credential?.accountId === (tag === 'fixture-switch' ? 'wrong-fixture-account' : fixtures.accountId) &&
    (credential?.idToken === undefined || credential.idToken === null || credential.idToken === '');
  const callbackIdPresent = typeof callbackId === 'string' && callbackId.length > 0;
  const valid = typeof id === 'string' && id.length > 0 && !pending.has(id) &&
    (protocol === 'chat' || protocol === 'responses') && typeof stream === 'boolean' &&
    model === 'gpt-6.2-sol' && (tag === `fixture-${protocol}-${stream ? 'stream' : 'nonstream'}` ||
      ((tag === 'fixture-switch' || tag === 'fixture-hold') && protocol === 'chat' && !stream)) &&
    body && typeof body === 'object' && !Array.isArray(body) &&
    body.model === 'gpt-6.2-sol' && body.stream === stream && credentialValid && callbackIdPresent;
  record({ type: 'execute', id, protocol, stream, model, tag, credentialValid, valid, callbackIdPresent });
  if (!valid) {
    send({ type: 'failure', id, status: 500, message: 'invalid integration fixture' });
    return;
  }
  if (tag === 'fixture-hold') return;
  const chunks = payloads(protocol, stream, model, tag);
  if (!stream) {
    const split = Math.ceil(chunks[0].length / 2);
    chunks.splice(0, 1, chunks[0].slice(0, split), chunks[0].slice(split));
  }
  pending.set(id, { chunks, index: 0, awaitingAck: false });
  const contentType = protocol === 'chat' ? 'application/json' : stream ? 'text/event-stream' : 'application/json';
  send({ type: 'headers', id, status: 200, headers: { 'content-type': [contentType] } });
  next(id);
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch {
    record({ type: 'invalid-json' });
    return;
  }
  if (message.type === 'execute') return execute(message);
  if (message.type === 'cancel') {
    const existed = pending.delete(message.id);
    record({ type: 'cancel', id: message.id, existed });
    return;
  }
  if (message.type === 'ack') {
    const state = pending.get(message.id);
    const valid = Boolean(state?.awaitingAck);
    record({ type: 'ack', id: message.id, valid });
    if (valid) {
      state.awaitingAck = false;
      next(message.id);
    }
    return;
  }
  record({ type: 'invalid-message' });
});

record({ type: 'ready', version: 1 });
send({ type: 'ready', version: 1 });
