#!/usr/bin/env node
// Deploy the production pair: pinned images, no build, no moving tag.
//
// This is the deployment file's channel: `docker-compose.prod.yml` names `IDSH_IMAGE` and
// `GCB_IMAGE`, and this script only drives it — pull the pinned tags, recreate, verify. It never
// builds: the image it deploys is the one a release published, and a locally built one would not
// be that release. Until the plugins are published there is no such image, and the pre-release
// path is `pnpm deploy:dev`. `GCB_IMAGE` is the operator's in both channels: the broker's
// checkout is not this repository.
//
// `--dry` resolves the config, checks the image *names*, the health check and the strict bind
// sources, and stops — it neither pulls nor recreates. `--no-pull` skips step 1 for images that are
// already local.
import { execFile, spawn } from 'node:child_process'
import { statSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const repo = fileURLToPath(new URL('../../', import.meta.url))
const cliArgs = process.argv.slice(2)
for (const arg of cliArgs) {
  if (!['--dry', '--no-pull'].includes(arg)) {
    console.error(
      `deploy:prod: unknown option ${arg}` +
        (arg === '--build'
          ? ' — this tool never builds; the pre-release path is pnpm deploy:dev'
          : ''),
    )
    process.exit(2)
  }
}
const dry = cliArgs.includes('--dry')
const noPull = cliArgs.includes('--no-pull')

const die = (message: string): never => {
  console.error(`deploy:prod: ${message}`)
  process.exit(1)
}

const run = async (cmd: string, args: string[], extraEnv: Record<string, string> = {}) => {
  const { stdout } = await execFileAsync(cmd, args, {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  })
  return stdout
}

const stderrOf = (error: unknown): string => {
  if (typeof error === 'object' && error !== null) {
    // `docker exec` reports failures with an empty stderr; a blank line is not a reason.
    if ('stderr' in error && typeof error.stderr === 'string' && error.stderr.trim() !== '') {
      return error.stderr.trim()
    }
    if ('message' in error && typeof error.message === 'string') {
      return error.message.trim()
    }
  }
  return String(error).trim()
}

/** Run with the terminal attached: a multi-gigabyte pull must not go silent, nor hit a 1 MiB cap. */
const runStreaming = (cmd: string, args: string[], extraEnv: Record<string, string> = {}) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd: repo,
      env: { ...process.env, ...extraEnv },
      stdio: 'inherit',
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolve()
        return
      }
      reject(
        new Error(
          code === null ? `terminated by ${String(signal)}` : `exited with ${String(code)}`,
        ),
      )
    })
  })

// docker is not on every PATH this runs under, so resolve it: $DOCKER, then PATH, then the usual
// places — the same order `deploy-dev.ts` uses, for the same reason.
const resolveDocker = async (): Promise<string> => {
  const candidates = [
    process.env.DOCKER,
    'docker',
    '/usr/local/bin/docker',
    '/usr/bin/docker',
    '/opt/bin/docker',
  ].filter((candidate): candidate is string => typeof candidate === 'string')
  for (const candidate of candidates) {
    try {
      await run(candidate, ['version'])
      return candidate
    } catch {
      // not this one
    }
  }
  for (const candidate of candidates) {
    try {
      await fs.access(candidate, fs.constants.X_OK)
      return candidate
    } catch {
      // not this one either
    }
  }
  return die(
    'docker not found — run this on the host with docker on PATH, or set DOCKER=/path/to/docker',
  )
}

const dockerBin = await resolveDocker()
const docker = (args: string[], extraEnv?: Record<string, string>) => run(dockerBin, args, extraEnv)

/**
 * Not a moving reference: `:latest` is refused, and a tag or digest is required; whether the tag
 * itself is immutable is still the operator's promise.
 */
const pinnedRef = (ref: string): boolean => {
  if (ref.includes('@sha256:')) {
    return true
  }
  const last = ref.slice(ref.lastIndexOf('/') + 1)
  const colon = last.indexOf(':')
  return colon > 0 && last.slice(colon + 1) !== 'latest'
}

// A deployment that supervises the broker on the host has no broker overlay; the base and the
// channel are the whole config then, and there is no broker image to pin.
const files = ['docker-compose.yml']
if (
  await fs.access(path.join(repo, 'docker-compose.broker.yml')).then(
    () => true,
    () => false,
  )
) {
  files.push('docker-compose.broker.yml')
}
if (
  await fs.access(path.join(repo, 'docker-compose.agent.yml')).then(
    () => true,
    () => false,
  )
) {
  files.push('docker-compose.agent.yml')
}
files.push('docker-compose.prod.yml')
const missing = (
  await Promise.all(
    files.map(async file => {
      try {
        await fs.access(path.join(repo, file))
        return undefined
      } catch {
        return file
      }
    }),
  )
).find(file => file !== undefined)
if (missing !== undefined) {
  die(`${missing} is missing next to tools/`)
}
const hasBroker = files.includes('docker-compose.broker.yml')
const hasAgent = files.includes('docker-compose.agent.yml')

const env = {
  UID: String(process.getuid?.() ?? ''),
  GID: String(process.getgid?.() ?? ''),
}

const composeEnv = {
  ...env,
  ...(process.env.GCB_IMAGE === undefined ? {} : { GCB_IMAGE: process.env.GCB_IMAGE }),
}
const composeWith = (list: readonly string[], args: string[]) =>
  docker(['compose', ...list.flatMap(file => ['-f', file]), ...args], composeEnv)
const compose = (args: string[]) => composeWith(files, args)

// Resolve first: this is the deployment about to be created, not the one running now.
interface Resolved {
  services?: Record<
    string,
    {
      image?: string
      healthcheck?: { test?: unknown; disable?: boolean }
      volumes?: { type?: string; source?: string; bind?: { create_host_path?: boolean } }[]
    }
  >
}
const raw = await compose(['config', '--format', 'json']).catch((error: unknown) =>
  die(`the compose files do not resolve:\n${stderrOf(error)}`),
)
const resolved = JSON.parse(raw) as Resolved
const service = resolved.services?.dsh ?? {}
const agent = resolved.services?.['idsh-agent'] ?? {}
const image = service.image ?? ''
if (image === '') {
  die('the dsh service names no image; set IDSH_IMAGE in the shell or in .env')
}
if (!pinnedRef(image)) {
  die(`IDSH_IMAGE ${image} names no immutable tag — use a tag other than :latest, or a digest`)
}
// Resolved through compose, so the pin can live in the shell or in the deployment's `.env`.
const brokerImage = resolved.services?.gcb?.image ?? ''
if (hasBroker) {
  if (brokerImage === '') {
    die('the broker service names no image; set GCB_IMAGE in the shell or in .env')
  }
  if (!pinnedRef(brokerImage)) {
    die(
      `GCB_IMAGE ${brokerImage} names no immutable tag — use a tag other than :latest, or a digest`,
    )
  }
}
if (service.healthcheck?.test === undefined || service.healthcheck.disable === true) {
  die(
    'the deployment declares no health check (or disables it); the verification after up would fail on it',
  )
}
const agentImage = hasAgent ? (agent.image ?? '') : ''
if (hasAgent) {
  if (agentImage === '') {
    die('the idsh-agent service names no image')
  }
  if (!pinnedRef(agentImage)) {
    die(
      `the idsh-agent image ${agentImage} names no immutable tag — use a tag other than :latest, or a digest`,
    )
  }
  if (agent.healthcheck?.test === undefined || agent.healthcheck.disable === true) {
    die(
      'the idsh-agent service declares no health check (or disables it); the verification after up would fail on it',
    )
  }
}
// `up` removes the old container before it creates the new one, so a strict bind source that is
// missing takes the deployment down. Check those now, while nothing is at stake.
for (const [name, other] of Object.entries(resolved.services ?? {})) {
  for (const mount of other.volumes ?? []) {
    if (mount.type !== 'bind' || mount.bind?.create_host_path !== false) {
      continue
    }
    const source = mount.source ?? ''
    if (source === '') {
      die(`service ${name}: a bind mount names no source`)
    }
    try {
      statSync(source)
    } catch {
      die(`service ${name}: bind source ${source} does not exist; nothing was touched`)
    }
  }
}
console.log(`deploy:prod: dsh ${image}`)
if (hasBroker) {
  console.log(`deploy:prod: gcb ${brokerImage}`)
}
if (hasAgent) {
  console.log(`deploy:prod: idsh-agent ${agentImage}`)
}

if (dry) {
  console.log('deploy:prod: --dry — the config resolves; nothing was pulled or recreated')
  process.exit(0)
}

// 1) The images. A pinned tag is already immutable, so pulling is about presence, not freshness.
if (!noPull) {
  console.log('deploy:prod: pulling the pinned images')
  try {
    await runStreaming(
      dockerBin,
      ['compose', ...files.flatMap(file => ['-f', file]), 'pull'],
      composeEnv,
    )
  } catch (error) {
    die(
      `could not pull the pinned images:\n${stderrOf(error)}\n` +
        'pass --no-pull when both are already local, or fix the tags',
    )
  }
}

// 2) Recreate. `compose up` removes the old container before creating the new one, so the images
//    above are present first; `--no-build` keeps it from building the reset `build` stanza.
console.log('deploy:prod: recreating the deployment')
try {
  await compose([
    'up',
    '-d',
    '--no-build',
    '--force-recreate',
    // A deployment that dropped the broker overlay must not keep the old broker container, which
    // is exactly what would hold the socket the host broker is about to want.
    '--remove-orphans',
    ...(noPull ? ['--pull', 'never'] : []),
    // The service, on purpose: without one, `--force-recreate` would also tear down the broker
    // and its socket on a deploy that changed nothing.
    'dsh',
    ...(hasAgent ? ['idsh-agent'] : []),
  ])
} catch (error) {
  die(`the deployment did not come up:\n${stderrOf(error)}`)
}

// 3) Prove it: compose exiting 0 is not enough — the container compose created has to be running
//    the image that was named and its health check has to pass. The broker's own verification
//    makes the same two demands, and a recreate that kept the old container would pass every check
//    above.
const expected = (await docker(['image', 'inspect', '--format', '{{.Id}}', image])).trim()
const expectedAgent = hasAgent
  ? (await docker(['image', 'inspect', '--format', '{{.Id}}', agentImage])).trim()
  : ''
const WAIT_MS = 180_000
const POLL_MS = 2_000
const stateFormat =
  '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.Image}}'
// What compose created, or nothing until the loop finds it: both are answered inside, so neither
// needs an initial value here.
const waitForHealthy = async (
  serviceName: string,
  expectedImage: string,
  label: string,
): Promise<string> => {
  const deadline = Date.now() + WAIT_MS
  for (;;) {
    // Ask compose for the container it created: a name guessed here would be nobody's container.
    // `-a`: a container that failed to boot still exists, and its state is the diagnosis.
    const id = await compose(['ps', '-a', '-q', serviceName])
      .then(output => (output.trim().split(/\r?\n/u)[0] ?? '').trim())
      .catch(() => '')
    let seen: string
    if (id === '') {
      seen = 'no container'
    } else {
      try {
        seen = (await docker(['inspect', id, '--format', stateFormat])).trim()
      } catch (error) {
        seen = `inspect failed: ${stderrOf(error)}`
      }
    }
    const [status, health, actual] = seen.split(' ')
    if (status === 'running' && health === 'healthy' && actual === expectedImage) {
      console.log(`deploy:prod: ${label}: running, healthy, ${actual}`)
      return id
    }
    if (Date.now() >= deadline) {
      die(
        `the ${label} container did not prove itself within ${String(WAIT_MS / 1000)}s: ${seen}` +
          (actual === undefined || actual === '' || actual === expectedImage
            ? ''
            : ` (runs ${actual}, not ${expectedImage})`) +
          (health === 'none' ? ' — the compose file declares no health check' : '') +
          ' — the previous container may be gone; fix the cause and re-run',
      )
    }
    await new Promise(resolve => setTimeout(resolve, POLL_MS))
  }
}
const containerId = await waitForHealthy('dsh', expected, 'dsh')
if (hasAgent) {
  await waitForHealthy('idsh-agent', expectedAgent, 'idsh-agent')
}

// 4) Say what is running, from the container that just proved itself.
const readings = await Promise.all(
  (['dsh', 'gcb'] as const).map(async line => {
    try {
      const answer = await docker(['exec', containerId, line, '--version'], env)
      return `deploy:prod: dsh: ${line} ${answer.trim()}`
    } catch (error) {
      return `deploy:prod: warning — could not read ${line} — ${stderrOf(error)}`
    }
  }),
)
for (const reading of readings) {
  console.log(reading)
}
