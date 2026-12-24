/**
 * The host broker's YAML configuration and the comment-preserving edits the layout operation makes.
 *
 * The file carries the broker's own startup options and the deployment environment path. It lives
 * outside every dsh mount, so the agent neither reads nor rewrites it. The edit follows the
 * credential broker's approach: parse a YAML document, set the typed path, and write an atomically
 * replaced file only after the result validates.
 */
import { randomUUID } from 'node:crypto'
import { chmod, chown, type FileHandle, open, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'

import { parseDocument, type Document } from 'yaml'

import type { BrokerOptions } from './broker.ts'
import { MAX_TIMER_MS, TIMEOUT_SLACK_MS } from './constants.ts'

export interface HostConfigGcb {
  readonly checkout?: string
  readonly deployDir?: string
  readonly host?: boolean
  readonly compose?: readonly string[]
  readonly service?: string
  readonly probeRepo?: string
  readonly socket?: string
  readonly clientImage?: string
}

export interface HostConfigDeployment {
  readonly envFile?: string
}

export interface HostConfig {
  readonly socket?: string
  readonly audit?: string
  readonly logDir?: string
  readonly procDir?: string
  readonly container?: string
  readonly docker?: string
  readonly git?: string
  readonly ip?: string
  readonly ss?: string
  readonly systemctl?: string
  readonly pnpm?: string
  readonly npm?: string
  readonly checkout?: string
  readonly rateLimit?: number
  readonly execTimeout?: number
  readonly gcb?: HostConfigGcb
  readonly deployment?: HostConfigDeployment
}

type RecordValue = Record<string, unknown>

const TOP_KEYS = [
  'socket',
  'audit',
  'logDir',
  'procDir',
  'container',
  'docker',
  'git',
  'ip',
  'ss',
  'systemctl',
  'pnpm',
  'npm',
  'checkout',
  'rateLimit',
  'execTimeout',
  'gcb',
  'deployment',
] as const
const GCB_KEYS = [
  'checkout',
  'deployDir',
  'host',
  'compose',
  'service',
  'probeRepo',
  'socket',
  'clientImage',
] as const
const DEPLOYMENT_KEYS = ['envFile'] as const
const FILE_MODE_MASK = 0o777

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function asRecord(value: unknown, where: string): RecordValue {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${where} must be a mapping`)
  }
  return value as RecordValue
}

function rejectUnknownKeys(record: RecordValue, allowed: readonly string[], where: string): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      throw new Error(`${where} has unknown key ${JSON.stringify(key)}`)
    }
  }
}

function optionalString(
  record: RecordValue,
  key: string,
  where: string,
  absolute = false,
): string | undefined {
  const value = record[key]
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${where}.${key} must be a non-empty string`)
  }
  if (absolute && !path.isAbsolute(value)) {
    throw new Error(`${where}.${key} must be an absolute path`)
  }
  return value
}

function optionalPositiveInteger(
  record: RecordValue,
  key: string,
  where: string,
  max = Number.POSITIVE_INFINITY,
): number | undefined {
  const value = record[key]
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error(`${where}.${key} must be a positive integer`)
  }
  if (value > max) {
    throw new Error(`${where}.${key} must be at most ${String(max)}`)
  }
  return value
}

function optionalBoolean(record: RecordValue, key: string, where: string): boolean | undefined {
  const value = record[key]
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== 'boolean') {
    throw new Error(`${where}.${key} must be a boolean`)
  }
  return value
}

function optionalCompose(record: RecordValue, where: string): string[] | undefined {
  const value = record['compose']
  if (value === undefined) {
    return undefined
  }
  const entries: unknown = typeof value === 'string' ? value.split(',') : value
  const list: unknown[] | undefined = Array.isArray(entries) ? (entries as unknown[]) : undefined
  if (list === undefined || list.length === 0) {
    throw new Error(`${where}.compose must be a non-empty list of absolute paths`)
  }
  return list.map((entry: unknown, index: number): string => {
    if (typeof entry !== 'string' || entry.trim() === '' || !path.isAbsolute(entry)) {
      throw new Error(`${where}.compose[${String(index)}] must be an absolute path`)
    }
    return entry
  })
}

/** Parse one YAML config text, refusing unknown keys, wrong types and relative private paths. */
export function parseHostConfig(text: string, file = 'host config'): HostConfig {
  let document: Document
  try {
    document = parseDocument(text, { schema: 'core', uniqueKeys: true, prettyErrors: true })
  } catch (error) {
    throw new Error(`${file}: ${messageOf(error)}`, { cause: error })
  }
  if (document.errors.length > 0) {
    throw new Error(`${file}: ${document.errors[0]?.message ?? 'invalid YAML'}`)
  }
  const raw: unknown = document.toJS()
  if (raw == null) {
    return {}
  }
  const root = asRecord(raw, file)
  rejectUnknownKeys(root, TOP_KEYS, file)
  const socket = optionalString(root, 'socket', file, true)
  const audit = optionalString(root, 'audit', file, true)
  const logDir = optionalString(root, 'logDir', file, true)
  const procDir = optionalString(root, 'procDir', file, true)
  const container = optionalString(root, 'container', file)
  const docker = optionalString(root, 'docker', file)
  const git = optionalString(root, 'git', file)
  const ip = optionalString(root, 'ip', file)
  const ss = optionalString(root, 'ss', file)
  const systemctl = optionalString(root, 'systemctl', file)
  const pnpm = optionalString(root, 'pnpm', file)
  const npm = optionalString(root, 'npm', file)
  const checkout = optionalString(root, 'checkout', file, true)
  const rateLimit = optionalPositiveInteger(root, 'rateLimit', file)
  const execTimeout = optionalPositiveInteger(
    root,
    'execTimeout',
    file,
    MAX_TIMER_MS - TIMEOUT_SLACK_MS,
  )
  const config: HostConfig = {
    ...(socket === undefined ? {} : { socket }),
    ...(audit === undefined ? {} : { audit }),
    ...(logDir === undefined ? {} : { logDir }),
    ...(procDir === undefined ? {} : { procDir }),
    ...(container === undefined ? {} : { container }),
    ...(docker === undefined ? {} : { docker }),
    ...(git === undefined ? {} : { git }),
    ...(ip === undefined ? {} : { ip }),
    ...(ss === undefined ? {} : { ss }),
    ...(systemctl === undefined ? {} : { systemctl }),
    ...(pnpm === undefined ? {} : { pnpm }),
    ...(npm === undefined ? {} : { npm }),
    ...(checkout === undefined ? {} : { checkout }),
    ...(rateLimit === undefined ? {} : { rateLimit }),
    ...(execTimeout === undefined ? {} : { execTimeout }),
  }
  const gcbRaw = root['gcb']
  let gcb: HostConfigGcb | undefined
  if (gcbRaw !== undefined) {
    const map = asRecord(gcbRaw, `${file}.gcb`)
    rejectUnknownKeys(map, GCB_KEYS, `${file}.gcb`)
    const fields = {
      checkout: optionalString(map, 'checkout', `${file}.gcb`, true),
      deployDir: optionalString(map, 'deployDir', `${file}.gcb`, true),
      host: optionalBoolean(map, 'host', `${file}.gcb`),
      compose: optionalCompose(map, `${file}.gcb`),
      service: optionalString(map, 'service', `${file}.gcb`),
      probeRepo: optionalString(map, 'probeRepo', `${file}.gcb`),
      socket: optionalString(map, 'socket', `${file}.gcb`, true),
      clientImage: optionalString(map, 'clientImage', `${file}.gcb`),
    }
    gcb = Object.fromEntries(
      Object.entries(fields).filter(([, value]) => value !== undefined),
    ) as HostConfigGcb
  }
  const deploymentRaw = root['deployment']
  let deployment: HostConfigDeployment | undefined
  if (deploymentRaw !== undefined) {
    const map = asRecord(deploymentRaw, `${file}.deployment`)
    rejectUnknownKeys(map, DEPLOYMENT_KEYS, `${file}.deployment`)
    const envFile = optionalString(map, 'envFile', `${file}.deployment`, true)
    deployment = envFile === undefined ? {} : { envFile }
  }
  return {
    ...config,
    ...(gcb === undefined ? {} : { gcb }),
    ...(deployment === undefined ? {} : { deployment }),
  }
}

/** Read a host config file; a missing or invalid file is a startup error, never a silent default. */
export async function loadHostConfig(file: string): Promise<HostConfig> {
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    throw new Error(`host config ${file} could not be read: ${messageOf(error)}`, { cause: error })
  }
  return parseHostConfig(text, file)
}

/** Translate the YAML shape into the options startBroker already understands. */
export function hostConfigToBrokerOptions(config: HostConfig): Partial<BrokerOptions> {
  const gcb = config.gcb
  return {
    ...(config.socket === undefined ? {} : { socketPath: config.socket }),
    ...(config.audit === undefined ? {} : { auditPath: config.audit }),
    ...(config.logDir === undefined ? {} : { logDir: config.logDir }),
    ...(config.procDir === undefined ? {} : { procDir: config.procDir }),
    ...(config.container === undefined ? {} : { container: config.container }),
    ...(config.docker === undefined ? {} : { dockerPath: config.docker }),
    ...(config.git === undefined ? {} : { gitPath: config.git }),
    ...(config.ip === undefined ? {} : { ipPath: config.ip }),
    ...(config.ss === undefined ? {} : { ssPath: config.ss }),
    ...(config.systemctl === undefined ? {} : { systemctlPath: config.systemctl }),
    ...(config.pnpm === undefined ? {} : { pnpmPath: config.pnpm }),
    ...(config.npm === undefined ? {} : { npmPath: config.npm }),
    ...(config.checkout === undefined ? {} : { checkout: config.checkout }),
    ...(config.rateLimit === undefined ? {} : { rateLimitPerMinute: config.rateLimit }),
    ...(config.execTimeout === undefined ? {} : { execTimeoutMs: config.execTimeout }),
    ...(gcb?.checkout === undefined ? {} : { gcbCheckout: gcb.checkout }),
    ...(gcb?.deployDir === undefined ? {} : { gcbDeployDir: gcb.deployDir }),
    ...(gcb?.host === true ? { gcbHostUpdate: true } : {}),
    ...(gcb?.compose === undefined ? {} : { gcbCompose: gcb.compose.join(',') }),
    ...(gcb?.service === undefined ? {} : { gcbService: gcb.service }),
    ...(gcb?.probeRepo === undefined ? {} : { gcbProbeRepo: gcb.probeRepo }),
    ...(gcb?.socket === undefined ? {} : { gcbSocket: gcb.socket }),
    ...(gcb?.clientImage === undefined ? {} : { gcbClientImage: gcb.clientImage }),
    ...(config.deployment?.envFile === undefined
      ? {}
      : { deploymentEnvPath: config.deployment.envFile }),
  }
}

/**
 * The keys a deployment env file assigns; the broker removes them from its own env when invoking
 * compose.
 */
export function readDeploymentEnvKeys(text: string): string[] {
  const keys = new Set<string>()
  for (const line of text.split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/u.exec(line)
    if (match?.[1] !== undefined) {
      keys.add(match[1])
    }
  }
  return [...keys].toSorted()
}

function lineEnding(text: string, file: string): string {
  const crlf = /\r\n/u.test(text)
  const bareLf = /(^|[^\r])\n/u.test(text)
  if (crlf && bareLf) {
    throw new Error(`${file} uses mixed line endings`)
  }
  return crlf ? '\r\n' : '\n'
}

/**
 * Set `gcb.socket` while keeping comments and every unrelated key. The edited text is parsed again
 * before it is returned, so a config the broker cannot load is never written.
 */
export function editHostConfigGcbSocket(text: string, file: string, socket: string): string {
  const newline = lineEnding(text, file)
  const document = parseDocument(text, { schema: 'core', uniqueKeys: true, prettyErrors: true })
  if (document.errors.length > 0) {
    throw new Error(`${file}: ${document.errors[0]?.message ?? 'invalid YAML'}`)
  }
  const raw: unknown = document.toJS()
  if (raw != null) {
    asRecord(raw, file)
  }
  document.setIn(['gcb', 'socket'], socket)
  const edited =
    newline === '\r\n' ? document.toString().replace(/\n/gu, '\r\n') : document.toString()
  parseHostConfig(edited, file)
  return edited
}

/** Set one deployment env key, preserving the other lines and comments. */
export function setDeploymentEnvValue(text: string, key: string, value: string): string {
  if (/\r|\n/u.test(value)) {
    throw new Error('deployment env value must be one line')
  }
  const newline = lineEnding(text, 'deployment env file')
  const pattern = new RegExp(`^(\\s*(?:export\\s+)?)${key}\\s*=`, 'u')
  let found = false
  const lines = text.split(/\r?\n/u)
  const edited = lines.map(line => {
    const match = pattern.exec(line)
    if (match === null) {
      return line
    }
    found = true
    return `${match[1] ?? ''}${key}=${value}`
  })
  if (!found) {
    if (edited.at(-1) === '') {
      edited.splice(-1, 0, `${key}=${value}`)
    } else {
      edited.push(`${key}=${value}`)
      edited.push('')
    }
  }
  return edited.join(newline)
}

/** Atomically replace host-only files, keeping each file's mode and ownership. */
export async function writeHostFilesAtomic(
  files: readonly { readonly file: string; readonly text: string }[],
): Promise<void> {
  const staged: { temp: string; file: string }[] = []
  try {
    for (const entry of files) {
      const existing = await stat(entry.file)
      if (!existing.isFile()) {
        throw new Error(`${entry.file} is not a regular file`)
      }
      const temp = path.join(
        path.dirname(entry.file),
        `.${path.basename(entry.file)}.${String(process.pid)}.${randomUUID()}.tmp`,
      )
      let handle: FileHandle | undefined
      try {
        handle = await open(temp, 'wx', existing.mode & FILE_MODE_MASK)
        await handle.writeFile(entry.text, 'utf8')
        await handle.sync()
        await handle.close()
        handle = undefined
        await chmod(temp, existing.mode & FILE_MODE_MASK)
        await chown(temp, existing.uid, existing.gid).catch(() => null)
      } catch (error) {
        await handle?.close().catch(() => null)
        await rm(temp, { force: true }).catch(() => null)
        throw error
      }
      staged.push({ temp, file: entry.file })
    }
    for (const entry of staged) {
      await rename(entry.temp, entry.file)
    }
  } catch (error) {
    await Promise.all(staged.map(entry => rm(entry.temp, { force: true }).catch(() => null)))
    throw error
  }
}
