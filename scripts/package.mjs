import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = await realpath(resolve(dirname(fileURLToPath(import.meta.url)), '..'))
const payload = [
  'worker/index.mjs',
  'worker/host-fetch.mjs',
  'worker/adapt.mjs',
  'worker/dot-client.mjs',
  'worker/request.mjs',
  'worker/response.mjs',
  'worker/session.mjs',
  'worker/image.mjs',
]
const platforms = {
  'linux:amd64': ['x86_64-unknown-linux-gnu', 'linux', 'x64', 'libcpa_dot.so', 'dot.so'],
  'linux:arm64': ['aarch64-unknown-linux-gnu', 'linux', 'arm64', 'libcpa_dot.so', 'dot.so'],
  'darwin:amd64': ['x86_64-apple-darwin', 'darwin', 'x64', 'libcpa_dot.dylib', 'dot.dylib'],
  'darwin:arm64': ['aarch64-apple-darwin', 'darwin', 'arm64', 'libcpa_dot.dylib', 'dot.dylib'],
  'windows:amd64': ['x86_64-pc-windows-msvc', 'win32', 'x64', 'cpa_dot.dll', 'dot.dll'],
  'windows:arm64': ['aarch64-pc-windows-msvc', 'win32', 'arm64', 'cpa_dot.dll', 'dot.dll'],
  'freebsd:amd64': ['x86_64-unknown-freebsd', 'freebsd', 'x64', 'libcpa_dot.so', 'dot.so'],
}

function command(name, args, options = {}) {
  const result = spawnSync(name, args, { cwd: root, encoding: 'utf8', ...options })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim()
    throw new Error(`${name} failed with exit code ${result.status}${output ? `\n${output}` : ''}`)
  }
  return result.stdout ?? ''
}

/** Resolve a Windows tool through PATH, reporting the search paths when it is absent. */
function resolveWindowsTool(name) {
  const found = spawnSync('where.exe', [name], { encoding: 'utf8' })
  const first = (found.stdout ?? '').split(/\r?\n/).map(line => line.trim()).find(Boolean)
  if (found.status !== 0 || !first) {
    throw new Error(`${name} is not on PATH; searched: ${(process.env.PATH ?? '').split(';').filter(Boolean).length} entries`)
  }
  return first
}

async function regularFile(file) {
  const stat = await lstat(file)
  if (!stat.isFile()) throw new Error(`Expected a regular file: ${file}`)
}

async function copy(source, destination) {
  await regularFile(source)
  await mkdir(dirname(destination), { recursive: true })
  await copyFile(source, destination)
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function metadata() {
  const data = JSON.parse(command('cargo', ['metadata', '--no-deps', '--locked', '--format-version', '1']))
  const pkg = data.packages.find(item => item.name === 'cpa-dot' &&
    (process.platform === 'win32'
      ? resolve(item.manifest_path).toLowerCase() === join(root, 'Cargo.toml').toLowerCase()
      : resolve(item.manifest_path) === join(root, 'Cargo.toml')))
  if (!pkg || !pkg.targets.some(target => target.name === 'cpa_dot' && target.kind.includes('cdylib'))) {
    throw new Error('Cargo metadata must contain the root cpa-dot package and cpa_dot cdylib')
  }
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(pkg.version)) {
    throw new Error(`Release version must be a three-component version: ${pkg.version}`)
  }
  const ref = process.env.GITHUB_REF ?? ''
  if (ref.startsWith('refs/tags/') && ref !== `refs/tags/v${pkg.version}`) {
    throw new Error(`Tag ${ref} does not match Cargo version v${pkg.version}`)
  }
  return { version: pkg.version, targetDirectory: data.target_directory }
}

function assertPlatform() {
  const target = platforms[`${process.env.TARGET_OS}:${process.env.ARCH}`]
  const runtime = process.report.getReport().header
  const hostMatches = process.platform !== 'win32' ||
    (process.arch === 'arm64' ? /^(arm64|aarch64)$/i : /^(amd64|x86_64)$/i).test(runtime.osMachine)
  if (!target || target[0] !== process.env.RUST_TARGET || target[1] !== process.platform || target[2] !== process.arch || !hostMatches) {
    throw new Error(`Native platform mismatch: ${process.env.TARGET_OS}/${process.env.ARCH}, ${process.env.RUST_TARGET}, Node ${process.platform}/${process.arch}`)
  }
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Node.js 22 or newer is required')
  return target
}

async function workerSmoke(entry) {
  await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe'] })
    let output = ''
    let error = ''
    const timer = setTimeout(() => { child.kill(); reject(new Error('Packaged worker startup timed out')) }, 15000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      output += chunk
      if (output.includes('\n')) child.stdin.end()
    })
    child.stderr.on('data', chunk => { error += chunk })
    child.on('error', reason => { clearTimeout(timer); reject(reason) })
    child.on('exit', code => {
      clearTimeout(timer)
      try {
        const first = output.split('\n')[0].trim()
        if (!first) throw new Error(`Packaged worker exited (${code}) without a ready line: ${error.trim() || '<no stderr>'}`)
        const ready = JSON.parse(first)
        if (code !== 0 || ready.type !== 'ready' || ready.version !== 1) throw new Error(`Unexpected worker startup (${code}): ${error.trim() || first}`)
        resolvePromise()
      } catch (reason) { reject(reason) }
    })
  })
}

async function main() {
  const mode = process.argv[2]
  if (mode === 'version') {
    console.log(metadata().version)
    return
  }
  if (mode !== 'build') throw new Error('Usage: node scripts/package.mjs version|build')
  const [target, , , libraryName, packageLibrary] = assertPlatform()
  const { version, targetDirectory } = metadata()
  const library = join(targetDirectory, target, 'release', libraryName)
  const scratch = await mkdtemp(join(tmpdir(), 'cpa-dot-ci-'))
  const stage = join(scratch, 'stage')
  const extracted = join(scratch, 'extracted')
  const smoke = join(scratch, process.platform === 'win32' ? 'smoke.exe' : 'smoke')
  const embeddedSmoke = join(scratch, process.platform === 'win32' ? 'embedded-smoke.exe' : 'embedded-smoke')
  const archiveName = `dot_${version}_${process.env.TARGET_OS}_${process.env.ARCH}.zip`
  const archive = join(scratch, archiveName)
  const files = [packageLibrary, 'INSTALL.txt', 'LICENSE', 'NODE-LICENSE.txt', ...payload]
  try {
    await mkdir(stage)
    await copy(library, join(stage, packageLibrary))
    await copy(join(root, 'scripts', 'INSTALL.txt'), join(stage, 'INSTALL.txt'))
    await copy(join(root, 'LICENSE'), join(stage, 'LICENSE'))
    await copy(process.env.DOT_NODE_LICENSE_PATH || join(root, 'NODE-LICENSE.txt'), join(stage, 'NODE-LICENSE.txt'))
    for (const file of payload) await copy(join(root, file), join(stage, file))
    if (process.platform === 'win32') {
      const compiler = resolveWindowsTool('cl.exe')
      command(compiler, ['/nologo', '/std:c11', '/W4', '/WX', '/O2', `/Fe:${smoke}`, `/Fo:${join(scratch, 'smoke.obj')}`, join(root, 'scripts', 'smoke.c')])
      command(compiler, ['/nologo', '/std:c11', '/W4', '/WX', '/O2', `/Fe:${embeddedSmoke}`, `/Fo:${join(scratch, 'embedded-smoke.obj')}`, join(root, 'scripts', 'embedded-smoke.c')])
    } else {
      command('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', join(root, 'scripts', 'smoke.c'), ...(process.platform === 'linux' ? ['-ldl'] : []), '-o', smoke])
      command('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', join(root, 'scripts', 'embedded-smoke.c'), ...(process.platform === 'linux' ? ['-ldl'] : []), '-o', embeddedSmoke])
    }
    if (process.platform === 'win32') {
      // GitHub's windows runners ship PowerShell 7 as pwsh; a plain Windows install only has
      // Windows PowerShell, which handles the same .NET archive APIs.
      const shell = ['pwsh', 'powershell.exe'].find(name => spawnSync(name, ['-NoProfile', '-Command', 'exit 0']).status === 0)
      if (!shell) throw new Error('Neither pwsh nor powershell.exe is available to build the archive')
      const zipCommand = '$ErrorActionPreference = "Stop"; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:DOT_STAGE, $env:DOT_ARCHIVE); [IO.Compression.ZipFile]::ExtractToDirectory($env:DOT_ARCHIVE, $env:DOT_EXTRACT)'
      command(shell, ['-NoProfile', '-Command', zipCommand], { env: { ...process.env, DOT_STAGE: stage, DOT_ARCHIVE: archive, DOT_EXTRACT: extracted } })
    } else {
      command('zip', ['-q', archive, ...files], { cwd: stage })
      const entries = command('unzip', ['-Z1', archive]).trim().split('\n').sort()
      if (JSON.stringify(entries) !== JSON.stringify([...files].sort())) throw new Error(`Unexpected archive entries: ${entries}`)
      command('unzip', ['-q', archive, '-d', extracted])
    }
    for (const file of files) {
      if (digest(await readFile(join(stage, file))) !== digest(await readFile(join(extracted, file)))) throw new Error(`Archive content mismatch: ${file}`)
    }
    await rm(join(extracted, 'worker'), { recursive: true })
    const output = command(smoke, [join(extracted, packageLibrary), version], { cwd: scratch })
    if (output) process.stdout.write(output)
    const embeddedOutput = command(embeddedSmoke, [join(extracted, packageLibrary)], { cwd: scratch, env: { ...process.env, PATH: '', TMPDIR: scratch, TEMP: scratch, TMP: scratch }, timeout: 30000 })
    if (embeddedOutput) process.stdout.write(embeddedOutput)
    for (const file of payload) await copy(join(stage, file), join(extracted, file))
    await workerSmoke(join(extracted, 'worker', 'index.mjs'))
    const dist = join(root, 'dist')
    await mkdir(dist, { recursive: true })
    await copyFile(archive, join(dist, archiveName))
    console.log(`Verified ${archiveName}`)
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}

main().catch(error => { console.error(error.stack ?? error); process.exitCode = 1 })
