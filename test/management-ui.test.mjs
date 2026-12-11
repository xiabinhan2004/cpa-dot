import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const html = await readFile(new URL('../src/management.html', import.meta.url), 'utf8')
const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/)?.[1]
assert.ok(script)

class Element {
  constructor(id) {
    this.id = id
    this.value = ''
    this.disabled = false
    this.textContent = ''
    this.className = ''
    this.options = []
    this.handlers = new Map()
  }
  addEventListener(name, handler) { this.handlers.set(name, handler) }
  replaceChildren() { this.options = []; this.value = '' }
  add(option) { this.options.push(option) }
  async click() { await this.handlers.get('click')?.({ target: this }) }
}

class Option {
  constructor(text, value) {
    this.text = text
    this.value = value
    this.disabled = false
  }
}

function makeFixture({ existingRuntime = false, noAccount = false } = {}) {
  const ids = ['key', 'load', 'clear', 'modelAccess', 'saveAccess', 'account', 'accountHint', 'save', 'reload', 'status']
  const elements = Object.fromEntries(ids.map(id => [id, new Element(id)]))
  const calls = []
  const accounts = [
    { name: 'first.json', label: '<img src=x>', path: '/auth/first.json', status: 'active', selectable: true },
    { name: 'second.json', path: '/auth/second.json', status: 'active', selectable: true },
    { name: 'disabled.json', path: '/auth/disabled.json', status: 'disabled', selectable: false },
  ]
  let runtime = { accepting: true, model_access_enabled: true, bundled_node_available: true, worker_path: existingRuntime ? '/old/worker.mjs' : '', node_path: existingRuntime ? '/old/node' : 'node', auth_path: noAccount ? '' : '/auth/first.json', request_timeout_secs: 300 }
  let validated = null
  let failAccounts = false
  let failPatch = false
  let reloadDelay = 0
  let suppressReload = false
  const json = value => ({ ok: true, status: 200, text: async () => JSON.stringify(value) })
  async function fetch(url, options) {
    calls.push({ url, ...options })
    assert.equal(options.headers.Authorization, 'Bearer fixture-management-key')
    if (url.endsWith('/accounts')) {
      if (failAccounts) return { ok: false, status: 502, text: async () => JSON.stringify({error: 'host unavailable'}) }
      return json({ accounts: noAccount ? [] : accounts })
    }
    if (url.endsWith('/runtime')) {
      if (reloadDelay-- > 0) return { ok: false, status: 404, text: async () => '' }
      return json(runtime)
    }
    if (url.endsWith('/validate')) {
      validated = JSON.parse(options.body)
      return json({ valid: true })
    }
    if (url.endsWith('/config')) {
      const body = JSON.parse(options.body)
      assert.equal(options.method, 'PATCH')
      if (failPatch) return { ok: false, status: 500, text: async () => JSON.stringify({error: 'write failed'}) }
      if (Object.hasOwn(body, 'model_access_enabled')) {
        assert.deepEqual(Object.keys(body), ['model_access_enabled'])
        if (!suppressReload) runtime = { ...runtime, model_access_enabled: body.model_access_enabled }
        reloadDelay = 1
        return json({ status: 'ok' })
      }
      assert.equal(body.auth_paths, null)
      assert.equal(body.auth_index, null)
      assert.deepEqual(Object.keys(body).sort(), ['auth_index', 'auth_path', 'auth_paths', 'node_path', 'worker_path'])
      assert.equal(body.auth_path, validated.auth_path)
      assert.equal(body.node_path, null)
      assert.equal(body.worker_path, null)
      if (!suppressReload) runtime = { ...runtime, auth_path: body.auth_path, worker_path: '', node_path: 'node' }
      reloadDelay = 1
      return json({ status: 'ok' })
    }
    throw new Error(`unexpected request ${url}`)
  }
  const context = {
    document: { querySelector: selector => elements[selector.slice(1)] },
    fetch,
    Option,
    setTimeout: callback => { callback(); return 1 },
    console,
  }
  runInNewContext(script, context, { filename: 'management.html' })
  elements.key.value = 'fixture-management-key'
  return { elements, calls, failAccounts: () => { failAccounts = true }, failPatch: () => { failPatch = true }, suppressReload: () => { suppressReload = true } }
}

test('loads account metadata, validates and saves the selected account, then confirms reload', async () => {
  const { elements, calls } = makeFixture()
  await elements.load.click()
  assert.equal(elements.account.value, '/auth/first.json')
  assert.equal(elements.account.options.length, 4)
  assert.equal(elements.account.options[3].disabled, true)
  assert.match(elements.account.options[1].text, /<img src=x>/)
  elements.account.value = '/auth/second.json'
  await elements.save.click()
  assert.match(elements.status.textContent, /配置已保存并加载/)
  assert.deepEqual(calls.map(call => call.url.split('/').pop()), ['runtime', 'accounts', 'validate', 'config', 'runtime', 'runtime'])
  await elements.clear.click()
  assert.equal(elements.key.value, '')
})

test('persists the model switch independently and keeps the selected account', async () => {
  const { elements, calls } = makeFixture()
  await elements.load.click()
  assert.equal(elements.modelAccess.value, 'true')
  elements.modelAccess.value = 'false'
  await elements.saveAccess.click()
  assert.match(elements.status.textContent, /模型访问已关闭并加载/)
  assert.equal(elements.account.value, '/auth/first.json')
  assert.deepEqual(JSON.parse(calls.find(call => call.url.endsWith('/config')).body), { model_access_enabled: false })
  elements.modelAccess.value = 'true'
  await elements.saveAccess.click()
  assert.match(elements.status.textContent, /模型访问已开启并加载/)
  assert.equal(elements.account.value, '/auth/first.json')
})

test('model switch works without an account or when the account list fails', async () => {
  const fixture = makeFixture({ noAccount: true })
  await fixture.elements.load.click()
  fixture.elements.modelAccess.value = 'false'
  await fixture.elements.saveAccess.click()
  assert.match(fixture.elements.status.textContent, /模型访问已关闭并加载/)
  fixture.failAccounts()
  await fixture.elements.reload.click()
  assert.equal(fixture.elements.modelAccess.value, 'false')
  assert.equal(fixture.elements.saveAccess.disabled, false)
  fixture.elements.modelAccess.value = 'true'
  await fixture.elements.saveAccess.click()
  assert.match(fixture.elements.status.textContent, /模型访问已开启并加载/)
})

test('saving an account preserves a disabled model switch', async () => {
  const { elements, calls } = makeFixture()
  await elements.load.click()
  elements.modelAccess.value = 'false'
  await elements.saveAccess.click()
  elements.account.value = '/auth/second.json'
  await elements.save.click()
  const patches = calls.filter(call => call.url.endsWith('/config')).map(call => JSON.parse(call.body))
  assert.equal(patches[0].model_access_enabled, false)
  assert.equal(Object.hasOwn(patches[1], 'model_access_enabled'), false)
  assert.match(elements.status.textContent, /配置已保存并加载/)
})

test('model switch distinguishes save failure and unconfirmed reload', async () => {
  const failed = makeFixture()
  await failed.elements.load.click()
  failed.failPatch()
  failed.elements.modelAccess.value = 'false'
  await failed.elements.saveAccess.click()
  assert.match(failed.elements.status.textContent, /保存模型开关失败/)
  assert.equal(failed.elements.saveAccess.disabled, false)
  const pending = makeFixture()
  pending.suppressReload()
  await pending.elements.load.click()
  pending.elements.modelAccess.value = 'false'
  await pending.elements.saveAccess.click()
  assert.match(pending.elements.status.textContent, /尚未确认加载/)
})

test('account save migrates a legacy external runtime to the bundled runtime', async () => {
  const { elements, calls } = makeFixture({ existingRuntime: true })
  await elements.load.click()
  await elements.save.click()
  const validated = JSON.parse(calls.find(call => call.url.endsWith('/validate')).body)
  assert.equal(validated.worker_path, '')
  assert.equal(validated.node_path, 'node')
  assert.match(elements.status.textContent, /配置已保存并加载/)
})

test('reports matching runtime without claiming that an unchanged configuration reloaded', async () => {
  const fixture = makeFixture()
  fixture.suppressReload()
  await fixture.elements.load.click()
  await fixture.elements.save.click()
  assert.match(fixture.elements.status.textContent, /运行状态与所选配置一致/)
  assert.match(fixture.elements.status.textContent, /本次重载结果尚未单独确认/)
  assert.doesNotMatch(fixture.elements.status.textContent, /配置已保存并加载/)
})

test('requires a selectable account before making a save request', async () => {
  const { elements, calls } = makeFixture()
  await elements.load.click()
  elements.account.value = '/auth/disabled.json'
  await elements.save.click()
  assert.equal(calls.length, 2)
  assert.match(elements.status.textContent, /请选择可用的账号/)
})

test('reports when the saved configuration is not observed as loaded', async () => {
  const fixture = makeFixture()
  fixture.suppressReload()
  await fixture.elements.load.click()
  fixture.elements.account.value = '/auth/second.json'
  await fixture.elements.save.click()
  assert.match(fixture.elements.status.textContent, /尚未确认加载/)
})

test('disables save after account list retrieval fails', async () => {
  const fixture = makeFixture()
  await fixture.elements.load.click()
  assert.equal(fixture.elements.save.disabled, false)
  fixture.failAccounts()
  await fixture.elements.reload.click()
  assert.equal(fixture.elements.save.disabled, true)
  assert.equal(fixture.elements.account.disabled, true)
  assert.match(fixture.elements.status.textContent, /读取失败/)
})
