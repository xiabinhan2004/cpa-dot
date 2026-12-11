import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [base, key, modulePath, mode = 'success', workerDir = ''] = process.argv.slice(2)
assert.ok(base && key && modulePath, 'usage: node dsh-rc3.mjs <base> <fixture-key> <pi-ai openai-completions.js> [success|baseline-400] [worker-directory]')
assert.ok(['success', 'baseline-400'].includes(mode))
const { streamSimple } = await import(pathToFileURL(modulePath).href)
const model = {
  id: 'dot/gpt-6.2-astra', name: 'Dot fixture', api: 'openai-completions', provider: 'dot-fixture',
  baseUrl: `${base}/v1`, reasoning: true, input: ['text', 'image'], contextWindow: 128000, maxTokens: 8192,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
}
let payload
const observedFetch = async (request, init) => {
  assert.equal(new URL(String(request)).origin, new URL(base).origin)
  payload = JSON.parse(init.body)
  return fetch(request, init)
}
const events = streamSimple(model, {
  systemPrompt: 'Fixture instructions',
  messages: [{ role: 'user', content: 'reply to the fixture', timestamp: 1 }],
  tools: [{ name: 'apply_patch', description: 'fixture tool', parameters: { type: 'object', properties: {} } }],
}, { apiKey: key, fetch: observedFetch, maxRetries: 0, reasoning: 'high', sessionId: 'fixture-session' })
const result = await events.result()
assert.deepEqual(payload.stream_options, { include_usage: true })
assert.equal(payload.store, false)
assert.equal(payload.model, model.id)
assert.equal(payload.max_completion_tokens, 8192)
assert.equal(payload.reasoning_effort, 'high')
assert.equal(payload.tools[0].function.name, 'apply_patch')
if (mode === 'baseline-400') {
  assert.equal(result.stopReason, 'error')
  assert.match(result.errorMessage ?? '', /400/)
  assert.match(result.errorMessage ?? '', /Dot worker request failed/)
  assert.ok(workerDir)
  const { adaptRequest } = await import(pathToFileURL(join(workerDir, 'adapt.mjs')).href)
  const { parseRequest } = await import(pathToFileURL(join(workerDir, 'request.mjs')).href)
  const reject = (body, expected) => assert.throws(() => adaptRequest(parseRequest('chat', body)), expected)
  const withoutStreamOptions = structuredClone(payload)
  delete withoutStreamOptions.stream_options
  const withoutStore = structuredClone(payload)
  delete withoutStore.store
  reject(payload, /request\.extra\.(?:stream_options|store)/)
  reject(withoutStreamOptions, /request\.extra\.store/)
  reject(withoutStore, /request\.extra\.stream_options/)
  delete withoutStreamOptions.store
  assert.doesNotThrow(() => adaptRequest(parseRequest('chat', withoutStreamOptions)))
  console.log('rc.3 pi-ai -> isolated CPA -> old worker: reproduced HTTP 400 before upstream')
  console.log('Old adapter separately rejects stream_options and store; removing both admits the same captured fixture request')
} else {
  assert.equal(result.stopReason, 'stop', `pi-ai returned ${result.stopReason}: ${result.errorMessage ?? ''}`)
  assert.equal(result.content.filter((block) => block.type === 'text').map((block) => block.text).join(''), 'UPSTREAM_OK')
  assert.equal(result.usage.totalTokens, 7)
  console.log('rc.3 pi-ai -> isolated CPA -> Dot -> fixture upstream: streaming content and usage passed')

  const toolContext = {
    systemPrompt: 'Fixture instructions',
    messages: [{ role: 'user', content: 'run a fixture tool', timestamp: 2 }],
    tools: [{ name: 'apply_patch', description: 'DSH tool fixture', parameters: { type: 'object', properties: { patch: { type: 'string' } } } }],
  }
  const options = { apiKey: key, fetch: observedFetch, maxRetries: 0, reasoning: 'high', sessionId: 'fixture-session' }
  const first = await streamSimple(model, toolContext, options).result()
  assert.equal(first.stopReason, 'toolUse', `pi-ai tool call returned ${first.stopReason}: ${first.errorMessage ?? ''}`)
  const call = first.content.find((block) => block.type === 'toolCall')
  assert.ok(call)
  assert.equal(call.id, 'dsh-call-1')
  assert.equal(call.name, 'apply_patch')
  assert.deepEqual(call.arguments, { patch: 'fixture' })
  toolContext.messages.push(first, {
    role: 'toolResult', toolCallId: call.id, toolName: call.name, isError: false, timestamp: 3,
    content: [{ type: 'text', text: 'TOOL_OK' }, { type: 'image', mimeType: 'image/png', data: 'aA==' }],
  })
  const resumed = await streamSimple(model, toolContext, options).result()
  assert.equal(resumed.stopReason, 'stop', `pi-ai continuation returned ${resumed.stopReason}: ${resumed.errorMessage ?? ''}`)
  assert.equal(resumed.content.filter((block) => block.type === 'text').map((block) => block.text).join(''), 'TOOL_IMAGE_OK')
  assert.equal(resumed.usage.totalTokens, 7)
  assert.equal(payload.messages.find((message) => message.role === 'tool')?.tool_call_id, call.id)
  assert.equal(payload.messages.at(-1).content[0].text, 'Attached image(s) from tool result:')
  console.log('rc.3 pi-ai tool alias and image-result continuation passed on the original fixture thread')
}
