/**
 * The host broker's YAML configuration and the comment-preserving edits the layout operation makes.
 *
 * The file carries the broker's own startup options and the deployment environment path. It lives
 * outside every dsh mount, so the agent neither reads nor rewrites it. The edit follows the
 * credential broker's approach: parse a YAML document, set the typed path, and write an atomically
 * replaced file only after the result validates.
 */
import { randomUUID } from 'node:crypto'
import type { Stats } from 'node:fs'
import {
  chmod,
  chown,
  type FileHandle,
  link,
  lstat,
  open,
  readFile,
  rename,
  rm,
} from 'node:fs/promises'
import path from 'node:path'

import { parseDocument, type Document } from 'yaml'

import type { BrokerOptions } from './broker.ts'
import { FILE_MODE, MAX_TIMER_MS, TIMEOUT_SLACK_MS } from './constants.ts'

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
  return Error.isError(error) ? error.message : String(error)
}

function isEnvSpace(char: string): boolean {
  return char !== '\n' && /\s/u.test(char)
}

function lineNumberAt(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index; i += 1) {
    if (text.charAt(i) === '\n') {
      line += 1
    }
  }
  return line
}

const ENV_KEY_CHAR = /^[A-Za-z0-9_.\-[\]]$/u

interface EnvAssignment {
  readonly key: string
  readonly start: number
  readonly end: number
  readonly prefix: string
}

/**
 * The assignments in a deployment env file, using Compose's dotenv forms: comments, optional
 * `export`, `=` or `:` separators, and quoted values that may span lines. Bare inherited keys are
 * not assignments. Unsupported text fails instead of being guessed at.
 */
function scanDeploymentEnv(text: string, file: string): EnvAssignment[] {
  const assignments: EnvAssignment[] = []
  const length = text.length
  let i = 0
  while (i < length) {
    while (i < length) {
      const char = text.charAt(i)
      if (char === '\n' || isEnvSpace(char)) {
        i += 1
        continue
      }
      if (char === '#') {
        while (i < length && text.charAt(i) !== '\n') {
          i += 1
        }
        continue
      }
      break
    }
    if (i >= length) {
      break
    }
    const start = i
    let keyStart = i
    if (text.startsWith('export', i)) {
      let next = i + 'export'.length
      if (next < length && isEnvSpace(text.charAt(next))) {
        while (next < length && isEnvSpace(text.charAt(next))) {
          next += 1
        }
        keyStart = next
        i = next
      }
    }
    let keyEnd = i
    let separator = ''
    while (i < length) {
      const char = text.charAt(i)
      if (char === '=' || char === ':') {
        separator = char
        keyEnd = i
        break
      }
      if (char === '\n') {
        keyEnd = i
        break
      }
      if (isEnvSpace(char)) {
        i += 1
        continue
      }
      if (!ENV_KEY_CHAR.test(char)) {
        throw new Error(
          `${file}: unsupported deployment env syntax at line ${String(lineNumberAt(text, i))}`,
        )
      }
      i += 1
    }
    if (separator === '') {
      const key = text.slice(keyStart, keyEnd).trim()
      if (key !== '' && /\s/u.test(key)) {
        throw new Error(
          `${file}: invalid deployment env variable at line ${String(lineNumberAt(text, start))}`,
        )
      }
      while (i < length && text.charAt(i) !== '\n') {
        i += 1
      }
      continue
    }
    const key = text.slice(keyStart, keyEnd).trim()
    if (key === '' || /\s/u.test(key)) {
      throw new Error(
        `${file}: invalid deployment env variable at line ${String(lineNumberAt(text, start))}`,
      )
    }
    i += 1
    while (i < length && isEnvSpace(text.charAt(i))) {
      i += 1
    }
    let end: number
    const first = text.charAt(i)
    if (first === "'" || first === '"') {
      i += 1
      let escaped = false
      while (i < length) {
        const current = text.charAt(i)
        if (current !== first) {
          if (!escaped && current === '\\') {
            escaped = true
            i += 1
            continue
          }
          escaped = false
          i += 1
          continue
        }
        if (escaped) {
          escaped = false
          i += 1
          continue
        }
        break
      }
      if (i >= length) {
        throw new Error(
          `${file}: unterminated quoted deployment env value at line ${String(lineNumberAt(text, start))}`,
        )
      }
      i += 1
      end = i
    } else {
      let lineEnd = text.indexOf('\n', i)
      if (lineEnd === -1) {
        lineEnd = length
      }
      let valueEnd = lineEnd
      if (valueEnd > i && text.charAt(valueEnd - 1) === '\r') {
        valueEnd -= 1
      }
      for (let j = i; j < valueEnd; j += 1) {
        if (text.charAt(j) === '#' && j > i && isEnvSpace(text.charAt(j - 1))) {
          let commentStart = j - 1
          while (commentStart > i && isEnvSpace(text.charAt(commentStart - 1))) {
            commentStart -= 1
          }
          valueEnd = commentStart
          break
        }
      }
      end = valueEnd
      i = lineEnd
    }
    assignments.push({ key, start, end, prefix: text.slice(start, keyStart) })
  }
  return assignments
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
  await recoverHostLayout(file)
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
  for (const assignment of scanDeploymentEnv(text, 'deployment env file')) {
    keys.add(assignment.key)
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
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) {
    throw new Error(`invalid deployment env key: ${key}`)
  }
  const newline = lineEnding(text, 'deployment env file')
  const encoded = encodeDeploymentEnvValue(value)
  const assignments = scanDeploymentEnv(text, 'deployment env file').filter(
    assignment => assignment.key === key,
  )
  if (assignments.length === 0) {
    if (text === '') {
      return `${key}=${encoded}${newline}`
    }
    return text.endsWith('\n')
      ? `${text}${key}=${encoded}${newline}`
      : `${text}${newline}${key}=${encoded}${newline}`
  }
  let edited = text
  for (const assignment of assignments.toReversed()) {
    edited = `${edited.slice(0, assignment.start)}${assignment.prefix}${key}=${encoded}${edited.slice(assignment.end)}`
  }
  return edited
}

/**
 * A dotenv value Compose parses literally: bare when every character is safe, single-quoted when
 * needed. Values that cannot be represented literally on one line are refused instead of escaped
 * differently from Compose.
 */
function encodeDeploymentEnvValue(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,[\]-]+$/u.test(value)) {
    return value
  }
  // oxlint-disable-next-line no-control-regex -- control characters cannot be written in one line
  if (/[\r\n'\\\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    throw new Error('deployment env value cannot be written literally on one line')
  }
  return `'${value}'`
}

interface HostLayoutJournalEntry {
  readonly file: string
  readonly backup: string
}

interface HostLayoutJournal {
  readonly files: readonly HostLayoutJournalEntry[]
}

/** The sidecar file that makes an interrupted two-file layout edit recoverable at the next start. */
export function hostLayoutJournalPath(configFile: string): string {
  return path.join(path.dirname(configFile), `.${path.basename(configFile)}.layout-journal`)
}

/** Refuse another layout edit while a previous one is still awaiting recovery. */
export async function assertNoPendingHostLayout(configFile: string): Promise<void> {
  const journalPath = hostLayoutJournalPath(configFile)
  try {
    await lstat(journalPath)
  } catch (error) {
    if (Error.isError(error) && 'code' in error && error.code === 'ENOENT') {
      return
    }
    throw new Error(
      `host layout journal ${journalPath} could not be inspected: ${messageOf(error)}`,
      {
        cause: error,
      },
    )
  }
  throw new Error(
    `a previous host layout edit did not finish; restart the host broker to recover ${journalPath} before previewing or applying another`,
  )
}

function parseHostLayoutJournal(text: string, file: string): HostLayoutJournal {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${messageOf(error)}`, { cause: error })
  }
  if (
    raw == null ||
    typeof raw !== 'object' ||
    !Array.isArray((raw as { files?: unknown }).files)
  ) {
    throw new Error(`${file} is not a host layout journal`)
  }
  const files = (raw as { files: unknown[] }).files
  const entries: HostLayoutJournalEntry[] = []
  for (const value of files) {
    if (
      value == null ||
      typeof value !== 'object' ||
      typeof (value as { file?: unknown }).file !== 'string' ||
      typeof (value as { backup?: unknown }).backup !== 'string'
    ) {
      throw new Error(`${file} has an invalid host layout journal entry`)
    }
    entries.push({
      file: (value as { file: string }).file,
      backup: (value as { backup: string }).backup,
    })
  }
  return { files: entries }
}

function tempPathFor(file: string, suffix: string): string {
  return path.join(
    path.dirname(file),
    `.${path.basename(file)}.${String(process.pid)}.${randomUUID()}.${suffix}`,
  )
}

async function writeNewFile(temp: string, text: string, mode: number): Promise<void> {
  let handle: FileHandle | undefined
  try {
    handle = await open(temp, 'wx', mode)
    await handle.writeFile(text, 'utf8')
    await handle.sync()
  } finally {
    await handle?.close().catch(() => null)
  }
}

/**
 * Put every original file back from its backup, then remove the journal. Backups use hard links so
 * restoring is another rename and the journaled state is idempotent if recovery is interrupted.
 */
async function restoreHostLayoutJournal(
  journalPath: string,
  journal: HostLayoutJournal,
): Promise<void> {
  for (const entry of journal.files) {
    let backup: Stats
    try {
      backup = await lstat(entry.backup)
    } catch (error) {
      if (Error.isError(error) && 'code' in error && error.code === 'ENOENT') {
        continue
      }
      throw error
    }
    if (!backup.isFile()) {
      throw new Error(`host layout backup ${entry.backup} is not a regular file`)
    }
    const restore = tempPathFor(entry.file, 'restore')
    await link(entry.backup, restore)
    try {
      await rename(restore, entry.file)
    } catch (error) {
      await rm(restore, { force: true }).catch(() => null)
      throw error
    }
  }
  await rm(journalPath, { force: true })
  await Promise.all(journal.files.map(entry => rm(entry.backup, { force: true }).catch(() => null)))
}

/**
 * Finish or undo a layout edit a previous broker process left between its two renames. Called at
 * startup before the mode is read, so the split state is never served.
 */
export async function recoverHostLayout(configFile: string): Promise<void> {
  const journalPath = hostLayoutJournalPath(configFile)
  let text: string
  try {
    text = await readFile(journalPath, 'utf8')
  } catch (error) {
    if (Error.isError(error) && 'code' in error && error.code === 'ENOENT') {
      return
    }
    throw new Error(`host layout journal ${journalPath} could not be read: ${messageOf(error)}`, {
      cause: error,
    })
  }
  await restoreHostLayoutJournal(journalPath, parseHostLayoutJournal(text, journalPath))
}

/**
 * Atomically replace host-only files, keeping each file's mode and ownership. The two layout files
 * are backed up behind a journal first, so a crash between renames is repaired at the next start.
 */
export async function writeHostFilesAtomic(
  files: readonly { readonly file: string; readonly text: string }[],
): Promise<void> {
  const first = files[0]
  if (first === undefined) {
    return
  }
  await assertNoPendingHostLayout(first.file)
  const journalPath = hostLayoutJournalPath(first.file)
  const staged: {
    temp: string
    file: string
    backup: string
  }[] = []
  try {
    for (const entry of files) {
      const existing = await lstat(entry.file)
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error(`${entry.file} is not a regular file`)
      }
      const temp = tempPathFor(entry.file, 'tmp')
      const backup = tempPathFor(entry.file, 'bak')
      try {
        await writeNewFile(temp, entry.text, existing.mode & FILE_MODE_MASK)
        await chmod(temp, existing.mode & FILE_MODE_MASK)
        await chown(temp, existing.uid, existing.gid)
        await link(entry.file, backup)
      } catch (error) {
        await rm(temp, { force: true }).catch(() => null)
        await rm(backup, { force: true }).catch(() => null)
        throw error
      }
      staged.push({ temp, file: entry.file, backup })
    }
    const journal: HostLayoutJournal = {
      files: staged.map(entry => ({ file: entry.file, backup: entry.backup })),
    }
    const journalTemp = tempPathFor(journalPath, 'tmp')
    try {
      await writeNewFile(journalTemp, `${JSON.stringify(journal, null, 2)}\n`, FILE_MODE)
      await chmod(journalTemp, FILE_MODE)
      await rename(journalTemp, journalPath)
    } catch (error) {
      await rm(journalTemp, { force: true }).catch(() => null)
      throw error
    }
    for (const entry of staged) {
      await rename(entry.temp, entry.file)
    }
    await rm(journalPath, { force: true })
    await Promise.all(staged.map(entry => rm(entry.backup, { force: true }).catch(() => null)))
  } catch (error) {
    const journalPresent = (await lstat(journalPath).catch(() => null)) !== null
    if (journalPresent && staged.length > 0) {
      try {
        await recoverHostLayout(first.file)
      } catch (recoveryError) {
        throw new Error(
          `${messageOf(error)}; the host layout could not be rolled back: ${messageOf(recoveryError)}`,
          { cause: recoveryError },
        )
      }
    }
    await Promise.all(
      staged.flatMap(entry =>
        journalPresent
          ? [rm(entry.temp, { force: true }).catch(() => null)]
          : [
              rm(entry.temp, { force: true }).catch(() => null),
              rm(entry.backup, { force: true }).catch(() => null),
            ],
      ),
    )
    throw error
  }
}
