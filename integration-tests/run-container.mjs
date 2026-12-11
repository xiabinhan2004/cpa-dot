import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const archive = resolve(process.argv[2] ?? '')
const image = process.env.DOT_CPA_IMAGE || 'eceasy/cli-proxy-api:v8.0.16'
const versionMatch = (await readFile(join(root, 'Cargo.toml'), 'utf8')).match(/^version\s*=\s*"([0-9]+\.[0-9]+\.[0-9]+)"/m)
assert.ok(versionMatch, 'Cargo version not found')
const version = versionMatch[1]
const token = 'fixture-real-worker-token'
const apiKey = randomBytes(16).toString('hex')
const managementKey = randomBytes(16).toString('hex')
const cpaPort = 24817
const events = []
let container = ''
let upstream
let store
let scratch

function docker(...args) {
  const result = spawnSync('docker', args, { cwd: root, encoding: 'utf8', timeout: 180000 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(`docker ${args[0]} failed: ${result.stderr || result.stdout}`)
  return result.stdout.trim()
}

async function listen(server, host) {
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(0, host, resolvePromise)
  })
  return server.address().port
}

function startUpstream() {
  return createServer(async (req, res) => {
    try {
      let content = ''
      for await (const chunk of req) content += chunk
      const body = JSON.parse(content)
      assert.equal(req.headers.authorization, `Bearer ${token}`)
      const method = String(body.method || '').split('/').pop()
      events.push(method)
      res.setHeader('content-type', 'application/json')
      if (method === 'Prewarm') return res.end(JSON.stringify({ thread: { id: 'fixture-thread' } }))
      if (method === 'AddUserMessage') return res.end(JSON.stringify({ turn: { id: 'fixture-turn' }, admissionOutcome: 'ADD_USER_MESSAGE_RESPONSE_ADMISSION_OUTCOME_STARTED' }))
      if (method === 'Attach') {
        res.setHeader('content-type', 'application/x-ndjson')
        const threadId = body.request?.threadId ?? 'fixture-thread'
        const frames = [
          { itemAgentMessageDelta: { params: { threadId, turnId: 'fixture-turn', itemId: 'fixture-message', delta: 'CONTAINER_OK' } } },
          { turnCompleted: { params: { threadId, turn: { id: 'fixture-turn', status: 'TURN_STATUS_COMPLETED' } } } },
        ]
        return res.end(frames.map(notification => JSON.stringify({ result: { notification } })).join('\n') + '\n')
      }
      res.statusCode = 400
      return res.end('{}')
    } catch {
      res.statusCode = 500
      res.end('{}')
    }
  })
}

async function api(base, path, { management = true, ...options } = {}) {
  const headers = { Authorization: `Bearer ${management ? managementKey : apiKey}`, ...(options.headers ?? {}) }
  const response = await fetch(`${base}${path}`, { ...options, headers, signal: AbortSignal.timeout(20000) })
  const text = await response.text()
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}: ${text.slice(0, 1000)}`)
  return text ? JSON.parse(text) : {}
}

async function waitFor(description, check, timeout = 90000) {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) { last = error }
    await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  }
  throw new Error(`${description} timed out${last ? `: ${last.message}` : ''}`)
}

async function main() {
  assert.ok(process.argv[2], 'usage: node integration-tests/run-container.mjs <linux release zip>')
  const bytes = await readFile(archive)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const arch = process.arch === 'x64' ? 'amd64' : process.arch === 'arm64' ? 'arm64' : ''
  assert.ok(arch, `unsupported host architecture: ${process.arch}`)
  scratch = await mkdtemp(join(tmpdir(), 'dot-docker-'))
  upstream = startUpstream()
  const upstreamPort = await listen(upstream, '127.0.0.1')
  let registryUrl = ''
  store = createServer((req, res) => {
    if (req.url === '/registry.json') {
      res.setHeader('content-type', 'application/json')
      return res.end(JSON.stringify({ schema_version: 2, plugins: [{
        id: 'dot', name: 'Dot fixture', description: 'Local fixture', author: 'test', version,
        install: { type: 'direct', artifacts: [{ goos: 'linux', goarch: arch, url: `${registryUrl}artifact.zip`, sha256, size: bytes.length }] },
      }] }))
    }
    if (req.url === '/artifact.zip') {
      res.setHeader('content-type', 'application/zip')
      return res.end(bytes)
    }
    res.writeHead(404).end()
  })
  const storePort = await listen(store, '127.0.0.1')
  registryUrl = `http://127.0.0.1:${storePort}/`
  const config = `config-version: 8\nserver:\n  host: "127.0.0.1"\n  port: ${cpaPort}\n  discovery:\n    enabled: false\nmanagement:\n  secret-key: "${managementKey}"\n  disable-control-panel: true\n  disable-auto-update-panel: true\naccess:\n  api-keys: ["${apiKey}"]\noauth:\n  auth-dir: "/root/.cli-proxy-api"\nrequests:\n  proxy-url: ""\nrouting:\n  retry:\n    request-retry: 0\nobservability:\n  logs:\n    debug: false\n    logging-to-file: false\n    request-log: false\n  usage:\n    usage-statistics-enabled: false\nplugins:\n  enabled: true\n  dir: "plugins"\n  store-sources:\n    - "${registryUrl}registry.json"\n  store-auth:\n    - match: "${registryUrl}"\n      type: "none"\n      apply-to: ["registry", "artifact"]\n      allow-insecure: true\n`
  const configPath = join(scratch, 'config.yaml')
  const authPath = join(scratch, 'auth.json')
  await writeFile(configPath, config)
  await writeFile(authPath, JSON.stringify({ type: 'codex', email: 'fixture@example.test', access_token: token, account_id: 'fixture-real-account' }))
  const name = `dot-container-${randomBytes(8).toString('hex')}`
  container = docker('run', '-d', '--name', name, '--network', 'host', '-e', `DOT_UPSTREAM_OVERRIDE=127.0.0.1:${upstreamPort}`, '-v', `${configPath}:/CLIProxyAPI/config.yaml`, '-v', `${authPath}:/root/.cli-proxy-api/auth.json`, image, './CLIProxyAPI', '-config', '/CLIProxyAPI/config.yaml', '-local-model')
  const base = `http://127.0.0.1:${cpaPort}`
  await waitFor('CPA startup', async () => {
    if (docker('inspect', '--format', '{{.State.Running}}', container) !== 'true') throw new Error('CPA container exited')
    return (await api(base, '/v0/management/plugins')).plugins
  })
  const catalogue = await api(base, '/v0/management/plugin-store')
  const entry = catalogue.plugins.find(item => item.id === 'dot' && item.source_url === `${registryUrl}registry.json`)
  assert.ok(entry, 'fixture registry not present in plugin store')
  const installed = await api(base, `/v0/management/plugin-store/dot/install?source=${encodeURIComponent(entry.source_id)}`, { method: 'POST' })
  assert.equal(installed.version, version)
  await waitFor('plugin registration', async () => (await api(base, '/v0/management/plugins')).plugins.find(item => item.id === 'dot' && item.registered))
  const account = await waitFor('fixture account', async () => (await api(base, '/v0/management/plugins/dot/accounts')).accounts.find(item => item.email === 'fixture@example.test' && item.selectable))
  const settings = { auth_path: account.path, worker_path: '', node_path: 'node', request_timeout_secs: 30 }
  const jsonHeaders = { 'content-type': 'application/json' }
  const validated = await api(base, '/v0/management/plugins/dot/validate', { method: 'POST', headers: jsonHeaders, body: JSON.stringify(settings) })
  assert.equal(validated.valid, true)
  await api(base, '/v0/management/plugins/dot/config', { method: 'PATCH', headers: jsonHeaders, body: JSON.stringify({ auth_path: account.path }) })
  await waitFor('account activation', async () => {
    const state = await api(base, '/v0/management/plugins/dot/runtime')
    return state.accepting && state.bundled_node_available && state.auth_path === account.path && !state.worker_path
  })
  const response = await api(base, '/v1/chat/completions', { management: false, method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ model: 'dot/gpt-6.2-sol', messages: [{ role: 'user', content: 'fixture' }] }) })
  assert.equal(response.choices[0].message.content, 'CONTAINER_OK')
  assert.ok(['Prewarm', 'Attach', 'AddUserMessage'].every(method => events.includes(method)))
  await api(base, '/v0/management/plugins/dot/config', { method: 'PATCH', headers: jsonHeaders,
    body: JSON.stringify({ worker_path: '/missing/legacy-worker.mjs', node_path: '/missing/legacy-node' }) })
  await waitFor('legacy runtime configuration', async () => {
    const saved = await api(base, '/v0/management/plugins/dot/config')
    const state = await api(base, '/v0/management/plugins/dot/runtime')
    return saved.worker_path === '/missing/legacy-worker.mjs' && saved.node_path === '/missing/legacy-node' &&
      state.accepting && state.auth_path === account.path && !state.worker_path && state.node_path === 'node'
  })
  docker('restart', container)
  await waitFor('embedded runtime after restart with stale legacy paths', async () => {
    const state = await api(base, '/v0/management/plugins/dot/runtime')
    return state.accepting && state.bundled_node_available && state.auth_path === account.path && !state.worker_path && state.node_path === 'node'
  })
  const migrated = await api(base, '/v1/chat/completions', { management: false, method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ model: 'dot/gpt-6.2-sol', messages: [{ role: 'user', content: 'legacy fixture' }] }) })
  assert.equal(migrated.choices[0].message.content, 'CONTAINER_OK')
  for (const enabled of [false, true]) {
    await api(base, '/v0/management/plugins/dot/config', { method: 'PATCH', headers: jsonHeaders, body: JSON.stringify({ model_access_enabled: enabled }) })
    await waitFor('model switch reload', async () => {
      const state = await api(base, '/v0/management/plugins/dot/runtime')
      return state.accepting && state.model_access_enabled === enabled && state.auth_path === account.path
    })
    await waitFor('model visibility', async () => {
      const models = await api(base, '/v1/models', { management: false })
      return Boolean(models.data?.some(model => model.id === 'dot/gpt-6.2-sol')) === enabled
    })
    const saved = await api(base, '/v0/management/plugins/dot/config')
    assert.equal(saved.model_access_enabled, enabled)
    assert.equal(saved.auth_path, account.path)
    if (!enabled) {
      const priorEvents = events.length
      const disabled = await fetch(`${base}/v1/chat/completions`, { method: 'POST', headers: { ...jsonHeaders, Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model: 'dot/gpt-6.2-sol', messages: [{ role: 'user', content: 'disabled' }] }), signal: AbortSignal.timeout(20000) })
      assert.notEqual(disabled.status, 200)
      assert.equal(events.length, priorEvents)
      assert.equal((await fetch(`${base}/v0/resource/plugins/dot/settings`)).status, 200)
      docker('restart', container)
      await waitFor('persisted disabled state after CPA restart', async () => {
        const state = await api(base, '/v0/management/plugins/dot/runtime')
        return state.accepting && state.model_access_enabled === false && state.auth_path === account.path
      })
      await waitFor('models remain hidden after CPA restart', async () => {
        const models = await api(base, '/v1/models', { management: false })
        return !models.data?.some(model => model.id === 'dot/gpt-6.2-sol')
      })
      const migratedConfig = await api(base, '/v0/management/plugins/dot/config')
      assert.equal(migratedConfig.worker_path, '/missing/legacy-worker.mjs')
      assert.equal(migratedConfig.node_path, '/missing/legacy-node')
      assert.equal(migratedConfig.auth_path, account.path)
    }
  }
  const resumed = await api(base, '/v1/chat/completions', { management: false, method: 'POST', headers: jsonHeaders,
    body: JSON.stringify({ model: 'dot/gpt-6.2-sol', messages: [{ role: 'user', content: 'resumed' }] }) })
  assert.equal(resumed.choices[0].message.content, 'CONTAINER_OK')
  const license = await fetch(`${base}/v0/resource/plugins/dot/licenses`, { signal: AbortSignal.timeout(10000) })
  assert.equal(license.status, 200)
  assert.match(await license.text(), /Node\.js is licensed/)
  const check = spawnSync('docker', ['exec', container, 'sh', '-c', 'if command -v node >/dev/null; then exit 1; fi'], { encoding: 'utf8' })
  assert.equal(check.status, 0, 'original CPA image unexpectedly contains Node')
  console.log(`Original CPA ${image}: store install, account selection, embedded runtime and fixture request passed (${arch})`)
}

try {
  await main()
} catch (error) {
  if (container) {
    const logs = spawnSync('docker', ['logs', '--tail', '150', container], { encoding: 'utf8', timeout: 10000 })
    process.stderr.write(`${logs.stdout ?? ''}${logs.stderr ?? ''}`)
  }
  console.error(error.stack ?? error)
  process.exitCode = 1
} finally {
  if (container) {
    const removed = spawnSync('docker', ['rm', '-f', container], { encoding: 'utf8', timeout: 30000 })
    if (removed.status !== 0) { console.error(`Container cleanup failed: ${removed.stderr}`); process.exitCode = 1 }
  }
  if (store) await new Promise(resolvePromise => store.close(resolvePromise))
  if (upstream) await new Promise(resolvePromise => upstream.close(resolvePromise))
  if (scratch) await rm(scratch, { recursive: true, force: true })
}
