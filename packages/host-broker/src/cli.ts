#!/usr/bin/env node
import path from 'node:path'
/**
 * `idsh-host` — start the host broker.
 *
 * Everything it needs is a path: the socket the container will connect to, and the audit log. Both
 * belong outside every bind mount, and the scheduler that keeps this process alive is the same one
 * that names them. No credentials are read here — the operations are host-local, and the router hop
 * (phase 3) will take its key from the same directory.
 */
import { parseArgs } from 'node:util'

import { type BrokerOptions, startBroker } from './broker.ts'
import { DEFAULT_EXEC_TIMEOUT_MS, MAX_TIMER_MS, TIMEOUT_SLACK_MS } from './constants.ts'
import { hostConfigToBrokerOptions, loadHostConfig } from './host-config.ts'

const USAGE = `Usage: idsh-host [--config <file>] [options]

The host side of @idsh/host-ops. Run it as the deployment's user, from the host's scheduler.

  --config <file>        Host-only YAML config; explicit flags override its values. Paths in the
                          file must be absolute; unknown keys are refused.
  --socket <path>        The unix socket to create (required unless set in --config)
  --audit <path>         Append-only JSON Lines, one line per request (required unless set in --config)
  --log-dir <dir>        Where log.tail reads (default /var/log)
  --proc-dir <dir>       Where proc.read reads (default /proc)
  --container <name>     The container deploy.* inspects (default dsh)
  --docker <path>        The docker client deploy.* runs (default docker)
  --git <path>           The git client deploy.build runs (default git)
  --ip <path>            The ip client net.status runs (default: the usual locations)
  --ss <path>            The ss client net.sockets runs (default: the usual locations)
  --systemctl <path>     The systemctl client service.status runs (default: the usual locations)
  --pnpm <path>          The pnpm client broker.update runs (default pnpm)
  --npm <path>           The npm client broker.update runs (default npm)
  --checkout <dir>       The checkout holding docker-compose.yml and docker-compose.dev.yml
                          (plus docker-compose.broker.yml when the broker runs in a container);
                          also the source broker.update rebuilds from when the CLI runs inside it
  --gcb-checkout <dir>   The credential broker's checkout; gcb.update pulls it, rebuilds
                          the container image from it and pins the host broker to it
  --gcb-deploy-dir <dir> The host broker's own directory, holding app.ref and gcb-host.pid
                          (default $HOME/.broker-host)
  --gcb-host             gcb.update also pins the host-supervised broker to the commit it built,
                          restarts it and waits until it has staged that commit
  --gcb-compose <files>  The compose file(s) that run the credential broker, comma-separated
  --gcb-service <name>   The service in those files that runs the broker (default gcb)
  --gcb-probe-repo <repo>
                         Repository gcb.update probes after recreating (owner/name)
  --gcb-socket <path>    Host-side gcb socket used to verify PR approval for source-root
                         builds; keep it outside the deployment checkout
  --gcb-client-image <tag>
                         Also rebuild the credential broker's client image from the same
                         checkout (for a deployment whose container bakes gcb-client)
  --rate-limit <n>       Requests per operation per minute (default 60)
  --exec-timeout <ms>    How long one operation may take (default 10000)
  -h, --help             Show this help

A directory this process creates is 0700 and the socket is chmodded 0600, so only the uid running
this process can open it. An existing directory is left as it is, but one that is group- or
world-writable is refused. There is no shell here: see the operation table in the README.
`

function number(
  value: string | undefined,
  fallback: number,
  name: string,
  max = Number.POSITIVE_INFINITY,
): number {
  if (value === undefined) {
    return fallback
  }
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(value)}`)
  }
  if (parsed > max) {
    throw new Error(`${name} must be at most ${String(max)}, got ${JSON.stringify(value)}`)
  }
  return parsed
}

/** The explicit flags, as partial broker options; absent flags stay absent so --config can apply. */
function optionsFrom(
  values: Record<string, string | boolean | undefined>,
  handlers: { shutdown?: () => void },
): Partial<BrokerOptions> {
  const text = (key: string): string | undefined => {
    const value = values[key]
    return typeof value === 'string' ? value : undefined
  }
  return {
    ...(text('socket') === undefined ? {} : { socketPath: text('socket') }),
    ...(text('audit') === undefined ? {} : { auditPath: text('audit') }),
    ...(text('log-dir') === undefined ? {} : { logDir: text('log-dir') }),
    ...(text('proc-dir') === undefined ? {} : { procDir: text('proc-dir') }),
    ...(text('container') === undefined ? {} : { container: text('container') }),
    ...(text('docker') === undefined ? {} : { dockerPath: text('docker') }),
    ...(text('git') === undefined ? {} : { gitPath: text('git') }),
    ...(text('ip') === undefined ? {} : { ipPath: text('ip') }),
    ...(text('ss') === undefined ? {} : { ssPath: text('ss') }),
    ...(text('systemctl') === undefined ? {} : { systemctlPath: text('systemctl') }),
    ...(text('pnpm') === undefined ? {} : { pnpmPath: text('pnpm') }),
    ...(text('npm') === undefined ? {} : { npmPath: text('npm') }),
    ...(text('checkout') === undefined ? {} : { checkout: text('checkout') }),
    ...(text('gcb-checkout') === undefined ? {} : { gcbCheckout: text('gcb-checkout') }),
    ...(text('gcb-deploy-dir') === undefined ? {} : { gcbDeployDir: text('gcb-deploy-dir') }),
    ...(values['gcb-host'] === true ? { gcbHostUpdate: true } : {}),
    ...(text('gcb-compose') === undefined ? {} : { gcbCompose: text('gcb-compose') }),
    ...(text('gcb-service') === undefined ? {} : { gcbService: text('gcb-service') }),
    ...(text('gcb-client-image') === undefined ? {} : { gcbClientImage: text('gcb-client-image') }),
    ...(text('gcb-probe-repo') === undefined ? {} : { gcbProbeRepo: text('gcb-probe-repo') }),
    ...(text('gcb-socket') === undefined ? {} : { gcbSocket: text('gcb-socket') }),
    // The supervisor restarts the process once it has drained; that is the self-update hand-off.
    stop: () => handlers.shutdown?.(),
    ...(text('rate-limit') === undefined
      ? {}
      : { rateLimitPerMinute: number(text('rate-limit'), 60, '--rate-limit') }),
    ...(text('exec-timeout') === undefined
      ? {}
      : {
          execTimeoutMs: number(
            text('exec-timeout'),
            DEFAULT_EXEC_TIMEOUT_MS,
            '--exec-timeout',
            // The wrapper schedules a timer this much later; past Node's ceiling it fires at 1 ms.
            MAX_TIMER_MS - TIMEOUT_SLACK_MS,
          ),
        }),
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      socket: { type: 'string' },
      audit: { type: 'string' },
      'log-dir': { type: 'string' },
      'proc-dir': { type: 'string' },
      container: { type: 'string' },
      docker: { type: 'string' },
      git: { type: 'string' },
      ip: { type: 'string' },
      ss: { type: 'string' },
      systemctl: { type: 'string' },
      pnpm: { type: 'string' },
      npm: { type: 'string' },
      checkout: { type: 'string' },
      'gcb-checkout': { type: 'string' },
      'gcb-deploy-dir': { type: 'string' },
      'gcb-host': { type: 'boolean' },
      'gcb-compose': { type: 'string' },
      'gcb-service': { type: 'string' },
      'gcb-probe-repo': { type: 'string' },
      'gcb-socket': { type: 'string' },
      'gcb-client-image': { type: 'string' },
      'rate-limit': { type: 'string' },
      'exec-timeout': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  })

  if (values.help === true) {
    process.stdout.write(USAGE)
    return
  }
  const configPath = values.config === undefined ? undefined : path.resolve(values.config)
  const config = configPath === undefined ? {} : await loadHostConfig(configPath)
  const handlers: { shutdown?: () => void } = {}
  const options = {
    ...hostConfigToBrokerOptions(config),
    ...optionsFrom(values, handlers),
    ...(configPath === undefined ? {} : { configPath }),
  } as BrokerOptions
  if (options.socketPath === undefined || options.auditPath === undefined) {
    process.stderr.write(USAGE)
    process.exitCode = 2
    return
  }

  const broker = await startBroker(options)

  process.stderr.write(`idsh-host: listening on ${options.socketPath}\n`)

  handlers.shutdown = () => {
    void broker.close().then(
      () => (process.exitCode = 0),
      () => (process.exitCode = 1),
    )
  }

  let stopping = false
  const stop = (signal: NodeJS.Signals): void => {
    if (stopping) {
      return
    }
    stopping = true
    process.stderr.write(`idsh-host: ${signal}, closing\n`)
    handlers.shutdown?.()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

await main().catch((error: unknown) => {
  process.stderr.write(`idsh-host: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
