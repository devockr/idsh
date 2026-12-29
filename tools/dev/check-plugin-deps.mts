#!/usr/bin/env node

/**
 * Check that a dsh plugin's runtime dependencies resolve inside the image.
 *
 * It installs `@idsh/remote-access` (whose only runtime dependency is `cookie`) into a throwaway
 * profile, points it at a mock host broker, boots `dsh web`, and waits for its `/auth/login` route
 * to answer. The plugin imports `cookie` at module load, so the route only appears once that
 * dependency resolved and the plugin activated.
 *
 * The dependency provisioning differs by image, so both paths are selectable:
 *
 * - `--mode link` (the default) adds the checkout's `packages/remote-access` with `link:`. In `:dev`
 *   the package resolves through the workspace graph installed at `/opt/dsh`, the same hoisted
 *   `node_modules` that serves a built checkout mounted over `/opt/dsh/packages` without one of its
 *   own. On a host, the checkout's own `pnpm install` supplies that graph.
 * - `--mode pack` packs the package to a tarball and adds it as `file:`, so pnpm installs its
 *   declared runtime dependencies into the check profile — the path a published package takes.
 *
 * Usage: node tools/dev/check-plugin-deps.mts [--mode link|pack] [--plugin <dir>] [--keep]
 *
 * - `--mode <link|pack>` picks the install path; `link` is the default.
 * - `--plugin <dir>` checks another package directory; its manifest must be `@idsh/remote-access` or
 *   install the same row id with a runtime dependency.
 * - `--keep` leaves the check profile and mock broker socket behind for inspection.
 *
 * `PROBE_DSH` overrides the dsh executable; `NPM_REGISTRY` is passed to pnpm/npm when set.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import fs from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const argv = process.argv.slice(2)
const flag = (name: string): boolean => argv.includes(name)
const values = (name: string): string[] => {
  const found: string[] = []
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== name) {
      continue
    }
    const value: string | undefined = argv[index + 1]
    if (value === undefined || value.startsWith('-')) {
      throw new Error(`${name} needs a value`)
    }
    found.push(value)
    index += 1
  }
  return found
}

const PROFILE = 'plugin-deps-check'
const MODE = values('--mode')[0] ?? 'link'
if (MODE !== 'link' && MODE !== 'pack') {
  throw new Error(`--mode must be link or pack, not ${JSON.stringify(MODE)}`)
}
const PLUGIN = path.resolve(
  values('--plugin')[0] ?? path.join(HERE, '..', '..', 'packages', 'remote-access'),
)
const KEEP = flag('--keep')
// PROBE_DSH points at another lib/bin.js, as ui-probe.mts documents.
const DSH = process.env.PROBE_DSH ?? 'dsh'
const dshArgv = (args: string[]): [string, string[]] =>
  DSH.endsWith('.js') ? [process.execPath, ['--expose-internals', DSH, ...args]] : [DSH, args]
const READINESS_TIMEOUT_MS = 60_000
const LOGIN_TIMEOUT_MS = 20_000
const STOP_TIMEOUT_MS = 5000
const OUTPUT_TAIL_CHARS = 2000
const HTTP_OK = 200

const HOME = await fs.mkdtemp(path.join(tmpdir(), 'dsh-plugin-deps-'))
const SOCKET = path.join(HOME, 'host.sock')
const OVERLAY = path.join(HOME, 'remote-access-check.yml')
const env: NodeJS.ProcessEnv = {
  ...process.env,
  DSH_HOME: HOME,
}
if (process.env.NPM_REGISTRY !== undefined) {
  env.npm_config_registry = process.env.NPM_REGISTRY
}

interface RunResult {
  status: number
  stdout: string
  stderr: string
}
const tail = (value: string): string => value.slice(-OUTPUT_TAIL_CHARS)
const run = (command: string, args: string[], opts: SpawnOptions = {}): Promise<RunResult> =>
  new Promise(resolve => {
    const proc = spawn(command, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      ...opts,
    })
    let stdout = ''
    let stderr = ''
    proc.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
    proc.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    proc.on('error', error => {
      stderr += `${error.message}\n`
      resolve({ status: 1, stdout, stderr })
    })
    proc.on('close', status => resolve({ status: status ?? 1, stdout, stderr }))
  })
const runDsh = (args: string[]): Promise<RunResult> => run(...dshArgv(args))

/** A stand-in host broker that keeps GitHub login enabled while the plugin boots. */
const broker = net.createServer(socket => {
  socket.setEncoding('utf8')
  let buffer = ''
  socket.on('data', (chunk: string) => {
    buffer += chunk
    const newline = buffer.indexOf('\n')
    if (newline === -1) {
      return
    }
    const line = buffer.slice(0, newline)
    buffer = buffer.slice(newline + 1)
    let op: unknown
    try {
      op = (JSON.parse(line) as { op?: unknown }).op
    } catch {
      op = undefined
    }
    const answer =
      op === 'webAuth.status'
        ? { ok: true, result: JSON.stringify({ enabled: true }) }
        : { ok: false, error: { message: 'unexpected broker operation' } }
    socket.write(`${JSON.stringify(answer)}\n`)
  })
})
await new Promise<void>((resolve, reject) => {
  broker.once('error', reject)
  broker.listen(SOCKET, resolve)
})

let child: ChildProcess | undefined
const stopChild = async (): Promise<void> => {
  const proc = child
  child = undefined
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return
  }
  proc.kill('SIGTERM')
  await new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      proc.kill('SIGKILL')
      resolve()
    }, STOP_TIMEOUT_MS)
    proc.once('close', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/** Boot the profile and resolve with the advertised URL once `dsh web` is up. */
const boot = (): Promise<string> =>
  new Promise((resolve, reject) => {
    const proc = spawn(
      ...dshArgv([
        '--profile',
        PROFILE,
        '--patch',
        OVERLAY,
        '--host',
        '127.0.0.1',
        '--port',
        '0',
        '--no-open',
      ]),
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    child = proc
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (error: unknown, url?: string): void => {
      if (settled) {
        return
      }
      settled = true
      if (error === undefined) {
        resolve(url ?? '')
      } else {
        reject(error)
      }
    }
    const failure = (reason: string): Error =>
      new Error(`${reason}\nstdout:\n${tail(stdout)}\nstderr:\n${tail(stderr)}`)
    const deadline = Date.now() + READINESS_TIMEOUT_MS
    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
      const match = /dsh web: (https?:\/\/\S+)/.exec(stdout)
      if (match?.[1] !== undefined) {
        finish(undefined, match[1])
        return
      }
      if (Date.now() > deadline) {
        finish(failure('timed out waiting for dsh web to start'))
      }
    })
    proc.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    proc.on('error', error => finish(error))
    proc.on('close', status =>
      finish(failure(`dsh exited with status ${String(status)} before the plugin was ready`)),
    )
  })

const waitForLogin = async (baseUrl: string): Promise<void> => {
  const entered = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  const target = new URL('auth/login', entered)
  const deadline = Date.now() + LOGIN_TIMEOUT_MS
  let last = 'no answer'
  while (Date.now() < deadline) {
    try {
      const response = await fetch(target, { redirect: 'manual' })
      const body = await response.text()
      if (response.status === HTTP_OK && /github/iu.test(body)) {
        return
      }
      last = `status ${String(response.status)}`
    } catch (error) {
      last = error instanceof Error ? error.message : String(error)
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`the plugin's login route did not become active (${last})`)
}

const describe = (result: RunResult): string =>
  `status ${String(result.status)}\nstdout:\n${tail(result.stdout)}\nstderr:\n${tail(result.stderr)}`

let status = 0
try {
  console.log(`plugin-deps check: ${MODE} ${PLUGIN}`)
  const prepared = await runDsh([PROFILE, '--from-default-profile', 'web', '--dump-config'])
  if (prepared.status !== 0) {
    throw new Error(`creating the check profile failed: ${describe(prepared)}`)
  }

  let spec: string
  if (MODE === 'link') {
    spec = `link:${PLUGIN}`
  } else {
    const packDir = path.join(HOME, 'pack')
    await fs.mkdir(packDir)
    const packed = await run('npm', ['pack', '--ignore-scripts', '--pack-destination', packDir], {
      cwd: PLUGIN,
    })
    if (packed.status !== 0) {
      throw new Error(`packing the plugin failed: ${describe(packed)}`)
    }
    const tarballs = (await fs.readdir(packDir)).filter(name => name.endsWith('.tgz'))
    if (tarballs.length !== 1) {
      throw new Error(`expected one plugin tarball, found ${String(tarballs.length)}`)
    }
    spec = `file:${path.join(packDir, tarballs[0] ?? '')}`
  }

  const installed = await runDsh(['plugin', '--profile', PROFILE, 'add', spec])
  if (installed.status !== 0) {
    throw new Error(`adding ${spec} failed: ${describe(installed)}`)
  }

  await fs.writeFile(
    OVERLAY,
    `- id: idsh-remote-access\n  config:\n    socketPath: ${JSON.stringify(SOCKET)}\n`,
  )

  const url = await boot()
  await waitForLogin(url)
  console.log(`plugin-deps check (${MODE}): ok — @idsh/remote-access loaded with cookie`)
} catch (error) {
  console.error(error)
  status = 1
} finally {
  await stopChild()
  broker.close()
  if (!KEEP) {
    await fs.rm(HOME, { recursive: true, force: true })
  }
}
process.exit(status)
