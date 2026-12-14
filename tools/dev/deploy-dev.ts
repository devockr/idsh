#!/usr/bin/env node
// Recreate the deployment from the `:dev` image, the way this repo intends: the dev overlay is
// always merged in, compose never builds (`pnpm dev` does that, in that order), and the binds are
// pre-flighted so a mistake cannot take the deployment down. `--dry` stops after the pre-flight.
//
// `docker compose up -d` removes the old container before creating the new one, so anything that
// would make the create fail is worth catching first.
//
// This one runs from a checkout on the host, where the root package.json makes `.ts` ESM. Tools
// the image ships and runs itself keep the `.mts` extension: /opt/dsh/tools has no package.json,
// so a `.ts` there would be CommonJS.
import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const repo = fileURLToPath(new URL('../../', import.meta.url))
const dry = process.argv.includes('--dry')

const die = (message: string): never => {
  console.error(`deploy:dev: ${message}`)
  process.exit(1)
}

const run = async (
  cmd: string,
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<string> => {
  const { stdout } = await execFileAsync(cmd, args, {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
  })
  return stdout
}

const stderrOf = (error: unknown): string => {
  if (typeof error === 'object' && error !== null) {
    if ('stderr' in error && typeof error.stderr === 'string') {
      return error.stderr.trim()
    }
    if ('message' in error && typeof error.message === 'string') {
      return error.message.trim()
    }
  }
  return String(error).trim()
}

// docker is not on every PATH this runs under — a login shell here has node and pnpm but not
// /usr/local/bin — so resolve it: $DOCKER, then PATH, then the usual places.
/** The first candidate that runs: on PATH, or the places a login shell may leave out. */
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
      // oxlint-disable-next-line no-await-in-loop -- candidates are probed in PATH order; the first working one wins
      await run(candidate, ['version'])
      return candidate
    } catch {
      // not this one
    }
  }
  for (const candidate of candidates) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- candidates are probed in PATH order; the first working one wins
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

let dockerBin: string | undefined
const docker = async (args: string[], extraEnv?: Record<string, string>): Promise<string> => {
  const bin = dockerBin ?? (await resolveDocker())
  dockerBin = bin
  return run(bin, args, extraEnv)
}

// A deployment that supervises the broker on the host has no broker overlay; the base and the
// channel are the whole config then.
const files = ['docker-compose.yml']
if (
  await fs.access(path.join(repo, 'docker-compose.broker.yml')).then(
    () => true,
    () => false,
  )
) {
  files.push('docker-compose.broker.yml')
}
files.push('docker-compose.dev.yml')
const hasBroker = files.includes('docker-compose.broker.yml')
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

const env = {
  UID: String(process.getuid?.() ?? ''),
  GID: String(process.getgid?.() ?? ''),
  // The broker overlay's image reference; dev is where a gcb change meets idsh, so the local
  // build is the default here and an operator can still override it.
  GCB_IMAGE: process.env.GCB_IMAGE ?? 'code-vaults/gcb-host:dev',
}
const compose = (args: string[]): Promise<string> =>
  docker(['compose', ...files.flatMap(file => ['-f', file]), ...args], env)

// 1) What will be deployed, and to which image — read from the resolved config, so this is the
//    deployment about to be created rather than the one that is running now.
interface Mount {
  type?: string
  source?: string
  target?: string
  read_only?: boolean
  bind?: { create_host_path?: boolean }
}
/** A bind mount compose will not create: both paths are known and the source is absolute. */
interface BindMount extends Mount {
  source: string
  target: string
}
const bindsOf = (list: Mount[]): BindMount[] =>
  list.filter(
    (mount): mount is BindMount =>
      mount.type === 'bind' &&
      typeof mount.source === 'string' &&
      typeof mount.target === 'string' &&
      mount.source.startsWith('/'),
  )
interface Service {
  image?: string
  container_name?: string
  pull_policy?: string
  volumes?: Mount[]
}
interface Resolved {
  name?: string
  services?: Record<string, Service>
}
const raw = await compose(['config', '--format', 'json']).catch((error: unknown) =>
  die(`the compose files do not resolve:\n${stderrOf(error)}`),
)
const resolved = JSON.parse(raw) as Resolved
const service = resolved.services?.dsh ?? {}
const image = service.image ?? 'devockr/idsh:dev'
// The broker service lives in `docker-compose.broker.yml` now, so its image is not in this
// channel's config to be checked by the generic loop below; dev still expects the local build.
if (hasBroker) {
  const broker = resolved.services?.gcb?.image ?? ''
  if (broker !== '') {
    try {
      await docker(['image', 'inspect', broker])
    } catch {
      die(`service gcb: image ${broker} is not in this daemon; nothing was touched`)
    }
  }
}
console.log(`deploy:dev: image ${image}`)

// 2) Pre-flight: create a throwaway container with exactly the mounts the config declares. A bind
//    source that does not resolve fails here, where nothing is at stake — `compose up` would fail
//    the same way *after* removing the old container, which is what makes this worth doing.
// Bind mounts only, and only those compose will not create itself: a named volume cannot fail to
// resolve, and checking one would create a stray volume; a bind compose creates cannot fail either.
const mounts = bindsOf(service.volumes ?? [])
// Only an explicit `create_host_path: false` means compose will refuse a missing source. The
// default is true, and compose either writes it out or leaves it to the default depending on its
// version — the 2.20.1 here writes `true`, Compose 5.5.0 omits it — so neither a missing field
// nor `true` may be read as "compose will create it".
const created = mounts.filter(mount => mount.bind?.create_host_path !== false)
const strict = mounts.filter(mount => mount.bind?.create_host_path === false)

// --mount, not -v: -v creates a missing host path on a standard engine, so the check would pass
// for the very mount it exists to catch, and would leave a root-owned directory behind even on
// --dry. Docker parses the value as CSV, so a field needing quoting goes to the warning pass
// instead: this daemon refuses a quoted field outright (measured), a standard engine accepts it.
const needsQuoting = (mount: BindMount): boolean => /[",]/.test(mount.source + mount.target)
const toArgs = (list: BindMount[]): string[] =>
  list.flatMap(mount => [
    '--mount',
    `type=bind,source=${mount.source},target=${mount.target}${mount.read_only ? ',readonly' : ''}`,
  ])
const gated = strict.filter(mount => !needsQuoting(mount))
const warned = [...created, ...strict.filter(needsQuoting)]

if (gated.length === 0) {
  console.log('deploy:dev: no bind needs pre-flighting')
} else {
  try {
    await docker(['run', '--rm', ...toArgs(gated), '--entrypoint', 'true', image])
  } catch (error) {
    die(`bind pre-flight failed, nothing was touched:\n${stderrOf(error)}`)
  }
  console.log('deploy:dev: bind pre-flight passed')
}
// Not a gate, but worth seeing: the outage this pre-flight was written for was a bind whose source
// was missing and which the daemon then refused.
if (warned.length > 0) {
  try {
    await docker(['run', '--rm', ...toArgs(warned), '--entrypoint', 'true', image])
  } catch (error) {
    console.log(
      `deploy:dev: warning — ${warned.length} bind(s) compose may create do not mount here:\n${stderrOf(error)}`,
    )
  }
}

// Every other service the same `up` creates can take the deployment down just as well, so the
// three failures that need nothing but the config and the daemon are checked here too: an image
// the daemon does not have, a container name another project already owns (the broker's sidecar
// is called `gcb` by default, which is now this overlay's name for it as well), and a strict bind
// source that is not there.
const project = resolved.name ?? ''
// oxlint-disable no-await-in-loop -- services are checked in declared order; the first failure is the answer
for (const [name, other] of Object.entries(resolved.services ?? {})) {
  if (name === 'dsh') {
    continue
  }
  // Three things make `up` refuse before it creates anything: an image this daemon does not have,
  // a container name another project holds, and a strict bind source that is not there. A source
  // that exists but has the wrong type or permissions is left to the container — `up` mounts it
  // happily, the healthcheck is what fails, and that lands after the removal. This dev-only script
  // accepts that trade instead of growing a checker per case.
  // Only an image compose will not pull is a failure to know about: a pullable one is fetched by
  // `up` itself, so refusing it here would reject a deployment that works.
  if (other.image && other.pull_policy === 'never') {
    try {
      await docker(['image', 'inspect', other.image])
    } catch {
      die(`service ${name}: image ${other.image} is not in this daemon; nothing was touched`)
    }
  }
  const containerName = other.container_name
  if (containerName) {
    // `docker inspect` exits non-zero when there is no such container — the first deploy, or the
    // one after `docker compose down` — which is a free name, not a conflict.
    let owner: string | undefined
    try {
      owner = (
        await docker([
          'inspect',
          '--type',
          'container',
          containerName,
          '--format',
          '{{ index .Config.Labels "com.docker.compose.project" }}',
        ])
      ).trim()
    } catch {
      owner = undefined
    }
    if (owner !== undefined && owner !== project) {
      die(
        `service ${name}: a container named ${containerName} already exists` +
          (owner === '' ? ' (no compose project)' : ` (project ${owner})`) +
          '; stop it or drop the service; nothing was touched',
      )
    }
  }
  for (const mount of bindsOf(other.volumes ?? [])) {
    if (mount.bind?.create_host_path === false) {
      try {
        statSync(mount.source)
      } catch {
        die(`service ${name}: bind source ${mount.source} does not exist; nothing was touched`)
      }
    }
  }
}
// oxlint-enable no-await-in-loop

if (dry) {
  console.log('deploy:dev: --dry, stopping before the recreate')
  process.exit(0)
}

// 3) Recreate. `--no-build` plus the overlay's `pull_policy: never` means this either uses the
//    image `pnpm dev` built or fails saying so.
//
//    The service's container is removed first, deliberately. Left in place, `up` creates the
//    replacement under a generated name (<project>_<service>), swaps it into position and drops
//    the old one — and a container manager watching docker events records that transient name as
//    a container, then keeps a dead entry it can never act on (a NAS UI showing a container that
//    does not exist). Removing the old container first leaves the name free, so `up` creates it
//    directly and the only name anything ever sees is the real one.
//    Removing the old container means anything that makes `up` fail takes the deployment down
//    with it, so what can be known first is checked first: with `pull_policy: never` a missing
//    image is the predictable failure, and it used to fail before anything was touched. The
//    pre-flight run above happens to prove the image exists too, but only when the deployment
//    mounts something — a config with no mounts never reaches docker before the removal.
const devImage =
  service.image ?? die('the overlay names no image, so there is nothing to recreate from')
try {
  await docker(['image', 'inspect', devImage])
} catch {
  die(`image ${devImage} is not in this daemon — run \`pnpm dev\` first; nothing was touched`)
}
console.log('deploy:dev: recreating (remove the container, then up --no-build)')
try {
  await compose(['rm', '-sf', 'dsh'])
  await compose(['up', '-d', '--no-build'])
} catch (error) {
  die(
    `compose recreate failed after the old container was removed — the deployment is down; fix the cause and run this again:\n${stderrOf(error)}`,
  )
}

// A container is not instant on a small NAS: every boot re-resolves the profile and its plugins,
// which has taken over two minutes here. The wait is therefore generous by default and overridable
// for a host that needs longer.
const configuredWaitMs = Number(process.env.DEPLOY_WAIT_MS)
// An empty value is 0 and a typo is NaN; both would make the loop below never run at all, which is
// the very false failure this is here to avoid. Only a positive, finite number overrides the default.
const READINESS_WAIT_MS =
  Number.isFinite(configuredWaitMs) && configuredWaitMs > 0 ? configuredWaitMs : 5 * 60 * 1000
const READINESS_POLL_MS = 4000

const isReady = async (): Promise<boolean> => {
  try {
    const running = await docker(['inspect', 'dsh', '--format', '{{.State.Running}}'])
    if (running.trim() !== 'true') {
      return false
    }
    const logs = await docker(['logs', '--tail', '100', 'dsh'])
    return logs.includes('dsh web:')
  } catch {
    return false
  }
}

const attempts = Math.ceil(READINESS_WAIT_MS / READINESS_POLL_MS)
for (let attempt = 1; attempt <= attempts; attempt++) {
  // oxlint-disable-next-line no-await-in-loop -- readiness poll: each attempt depends on the previous
  if (await isReady()) {
    // oxlint-disable-next-line no-await-in-loop -- reads the image only after readiness
    const runningImage = await docker(['inspect', 'dsh', '--format', '{{.Config.Image}}'])
    console.log(`deploy:dev: up — ${runningImage.trim()}`)
    process.exit(0)
  }
  // oxlint-disable-next-line no-await-in-loop -- waits before the next readiness poll
  await sleep(READINESS_POLL_MS)
}

// A false failure is worse than a slow one: when the wait runs out, show what the container
// actually said, so "not up yet" and "up but silent" can be told apart at a glance.
// `docker logs` writes the container's stderr to its own, and a boot that fails usually says why
// there — so take both streams, and fall back to the error text when the call itself fails.
const lastLines = await execFileAsync(dockerBin ?? 'docker', ['logs', '--tail', '20', 'dsh'], {
  cwd: repo,
  encoding: 'utf8',
})
  .then(({ stdout, stderr }) => `${stdout}${stderr}`)
  .catch((error: unknown) => stderrOf(error))
die(
  `the new container did not report "dsh web:" within ${Math.round(READINESS_WAIT_MS / 1000)}s ` +
    `(DEPLOY_WAIT_MS overrides it). Its last lines:\n${lastLines.trim()}`,
)
