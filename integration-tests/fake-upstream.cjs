'use strict';

// Stands in for the Codex Cloud gRPC endpoint so a real worker can run inside an isolated
// CPA process. It records each RPC method and answers with deterministic fixtures.

const http = require('node:http');

const port = Number(process.env.DOT_UPSTREAM_PORT);
const record = process.env.DOT_UPSTREAM_RECORD;
const fs = require('node:fs');

const RPC = '/oaiproto.codex_app_server_backend.ThreadService/';
let threadCounter = 0;

function note(entry) {
  if (record) fs.appendFileSync(record, `${JSON.stringify(entry)}\n`, 'utf8');
}

function frame(value) {
  return `${JSON.stringify(value)}\n`;
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      res.writeHead(400).end();
      return;
    }
    const authorization = req.headers.authorization;
    const credential = authorization === 'Bearer fixture-real-worker-token' ? 'selected'
      : authorization === 'Bearer wrong-real-worker-token' ? 'other' : 'invalid';
    if (credential !== 'selected') {
      note({ method: 'InvalidCredential', credential });
      res.writeHead(401).end();
      return;
    }
    if (req.url.startsWith('/backend-api/codex/images/')) {
      note({ method: 'Image', path: req.url, request: body, credential });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ generation_id: 'fixture-image', b64_json: 'aGVsbG8=' }], output_format: 'png' }));
      return;
    }
    const fullMethod = String(body.method || '');
    const method = fullMethod.includes('/') ? fullMethod.slice(fullMethod.lastIndexOf('/') + 1) : fullMethod;
    note({ method, request: body.request ?? null, credential });

    if (method === 'Prewarm') {
      threadCounter += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ thread: { id: `thread-${threadCounter}` } }));
      return;
    }
    if (method === 'AddUserMessage') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        turn: { id: 'turn-1' },
        admissionOutcome: 'ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STARTED',
      }));
      return;
    }
    if (method === 'Attach') {
      const threadId = body.request?.threadId ?? 'thread-1';
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(frame({ result: { notification: { itemAgentMessageDelta: { params: { threadId, turnId: 'turn-1', itemId: 'msg-1', delta: 'UPSTREAM_OK' } } } } }));
      res.write(frame({ result: { notification: { threadTokenUsageUpdated: { params: { threadId, turnId: 'turn-1', tokenUsage: { last: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } } } } } } }));
      res.write(frame({ result: { notification: { turnCompleted: { params: { threadId, turn: { id: 'turn-1', status: 'TURN_STATUS_COMPLETED' } } } } } }));
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`upstream-ready ${port}\n`);
});
