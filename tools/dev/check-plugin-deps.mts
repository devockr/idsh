#!/usr/bin/env node

/**
 * Check that a dsh plugin's runtime dependencies resolve inside the image.
 *
 * It installs `plugin-deps-fixture` (whose dependencies are a direct package and one with a nested
 * transitive dependency) into a throwaway profile, boots `dsh web`, and waits for the plugin to
 * write its marker: both imports must work before the check passes.
 *
 * The dependency provisioning differs by image, so both paths are selectable:
 *
 * - `--mode link` (the default) adds the fixture with `link:`. In `:dev` the fixture's own
 *   `node_modules` links into `/opt/dsh/node_modules`, so this exercises the workspace graph the
 *   image installed; the same hoisted `node_modules` serves a mounted built checkout without one of
 *   its own. On a host, the checkout's own `pnpm install` supplies that graph.
 * - `--mode pack` packs the fixture to a tarball and adds it as `file:`, so pnpm installs the
 *   fixture's declared runtime dependencies into the probe profile — the path a published package
 *   takes.
 *
 * Usage: node tools/dev/check-plugin-deps.mts [--mode link|pack] [--fixture <dir>] [--keep]
 *
 * - `--mode <link|pack>` picks the install path; `link` is the default.
 * - `--fixture <dir>` installs another copy of the fixture instead; its `apply()` must write
 *   `PLUGIN_DEPS_PROBE_MARKER` as the JSON object `{ cookie: 'probe', mime: 'text/plain' }`.
 * - `--keep` leaves the probe profile and marker behind for inspection.
 *
 * `PROBE_DSH` overrides the dsh executable; `NPM_REGISTRY` is passed to pnpm/npm when set.
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import fs from 'node:fs/promises'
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

const PROFILE = 'plugin-deps-probe'
const MODE = values('--mode')[0] ?? 'link'
if (MODE !== 'link' && MODE !== 'pack') {
  throw new Error(`--mode must be link or pack, not ${JSON.stringify(MODE)}`)
}
const FIXTURE = path.resolve(values('--fixture')[0] ?? path.join(HERE, 'plugin-deps-fixture'))
const KEEP = flag('--keep')
// PROBE_DSH points at another lib/bin.js, as ui-probe.mts documents.
const DSH = process.env.PROBE_DSH ?? 'dsh'
const dshArgv = (args: string[]): [string, string[]] =>
  DSH.endsWith('.js') ? [process.execPath, ['--expose-internals', DSH, ...args]] : [DSH, args]
const READINESS_TIMEOUT_MS = 60_000
const AFTER_READY_GRACE_MS = 2000
const STOP_TIMEOUT_MS = 5000
const OUTPUT_TAIL_CHARS = 2000

const HOME = await fs.mkdtemp(path.join(tmpdir(), 'dsh-plugin-deps-'))
const MARKER = path.join(HOME, 'marker.json')
const env: NodeJS.ProcessEnv = {
  ...process.env,
  DSH_HOME: HOME,
  PLUGIN_DEPS_PROBE_MARKER: MARKER,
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

/** Boot the profile and resolve with the marker once both the plugin and `dsh web` are up. */
const bootAndReadMarker = (): Promise<unknown> =>
  new Promise((resolve, reject) => {
    const proc = spawn(
      ...dshArgv(['--profile', PROFILE, '--host', '127.0.0.1', '--port', '0', '--no-open']),
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    )
    child = proc
    let stdout = ''
    let stderr = ''
    let ready = false
    let readySince: number | undefined
    let settled = false
    const finish = (error: unknown, value?: unknown): void => {
      if (settled) {
        return
      }
      settled = true
      if (error === undefined) {
        resolve(value)
      } else {
        reject(error)
      }
    }
    const failure = (reason: string): Error =>
      new Error(`${reason}\nstdout:\n${tail(stdout)}\nstderr:\n${tail(stderr)}`)
    const deadline = Date.now() + READINESS_TIMEOUT_MS
    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString()
      if (!ready && /dsh web: https?:\/\//.test(stdout)) {
        ready = true
        readySince = Date.now()
      }
    })
    proc.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    proc.on('error', error => finish(error))
    proc.on('close', status =>
      finish(failure(`dsh exited with status ${String(status)} before the plugin was ready`)),
    )
    const poll = async (): Promise<void> => {
      if (settled) {
        return
      }
      if (proc.exitCode !== null || proc.signalCode !== null) {
        finish(failure('dsh exited before the plugin was ready'))
        return
      }
      let marker: string | undefined
      try {
        marker = await fs.readFile(MARKER, 'utf8')
      } catch {
        // The marker appears only when the plugin's apply() runs; keep polling until it does.
      }
      if (ready && marker !== undefined) {
        finish(undefined, JSON.parse(marker) as unknown)
        return
      }
      if (ready && !settled && readySince !== undefined) {
        if (Date.now() - readySince > AFTER_READY_GRACE_MS) {
          finish(failure('dsh web is ready but the plugin did not write its marker'))
          return
        }
      }
      if (Date.now() > deadline) {
        finish(failure('timed out waiting for the plugin probe'))
        return
      }
      setTimeout(() => void poll(), 100)
    }
    setTimeout(() => void poll(), 100)
  })

const describe = (result: RunResult): string =>
  `status ${String(result.status)}\nstdout:\n${tail(result.stdout)}\nstderr:\n${tail(result.stderr)}`

let status = 0
try {
  console.log(`plugin-deps check: ${MODE} ${FIXTURE}`)
  const prepared = await runDsh([PROFILE, '--from-default-profile', 'web', '--dump-config'])
  if (prepared.status !== 0) {
    throw new Error(`creating the probe profile failed: ${describe(prepared)}`)
  }

  let spec: string
  if (MODE === 'link') {
    spec = `link:${FIXTURE}`
  } else {
    const packDir = path.join(HOME, 'pack')
    await fs.mkdir(packDir)
    const packed = await run('npm', ['pack', '--ignore-scripts', '--pack-destination', packDir], {
      cwd: FIXTURE,
    })
    if (packed.status !== 0) {
      throw new Error(`packing the fixture failed: ${describe(packed)}`)
    }
    const tarballs = (await fs.readdir(packDir)).filter(name => name.endsWith('.tgz'))
    if (tarballs.length !== 1) {
      throw new Error(`expected one fixture tarball, found ${String(tarballs.length)}`)
    }
    spec = `file:${path.join(packDir, tarballs[0] ?? '')}`
  }

  const installed = await runDsh(['plugin', '--profile', PROFILE, 'add', spec])
  if (installed.status !== 0) {
    throw new Error(`adding ${spec} failed: ${describe(installed)}`)
  }

  const marker = await bootAndReadMarker()
  if (
    typeof marker !== 'object' ||
    marker === null ||
    !('cookie' in marker) ||
    marker.cookie !== 'probe' ||
    !('mime' in marker) ||
    marker.mime !== 'text/plain'
  ) {
    throw new Error(`the plugin wrote an unexpected marker: ${JSON.stringify(marker)}`)
  }
  console.log(`plugin-deps check (${MODE}): ok — cookie=probe, mime=text/plain`)
} catch (error) {
  console.error(error)
  status = 1
} finally {
  await stopChild()
  if (!KEEP) {
    await fs.rm(HOME, { recursive: true, force: true })
  }
}
process.exit(status)
