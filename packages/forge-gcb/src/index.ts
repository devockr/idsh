import { createProvider, type ProviderOptions } from './provider.ts'
import type { ForgeProvider } from './types.ts'

export type {
  ChangeRequestBrief,
  ChangeRequestCheck,
  ChangeRequestIssue,
  ChangeRequestKey,
  ChangeRequestRef,
  ChangeRequestReviewer,
  ChangeRequestSnapshot,
  ChangeRequestState,
  ChecksRollup,
  ForgeActionFailure,
  ForgeFailure,
  ForgeFailureCode,
  ForgeProvider,
  ForgeReadiness,
  ForgeRepository,
  Mergeability,
  MergeMethod,
  MergeRequest,
  ReviewDecision,
  ReviewVerdict,
} from './types.ts'
export { createProvider, type ProviderOptions } from './provider.ts'
export { changeRequestUrl, fileUrl, parsePullRequestUrl, parseRemoteUrl } from './url.ts'

/** Where the gcb-backed forge provider gets its data. */
export interface Config {
  /** The gcb executable; defaults to `gcb`. */
  readonly gcbCommand?: string
  /** The lowercase GitHub hosts this provider serves; `github.com` by default. */
  readonly hosts?: readonly string[]
  /** The host gh account login; absent asks gcb to use its authorized person (`--as-user`). */
  readonly account?: string
  /** How long one `gcb gh` call may take, in milliseconds. */
  readonly timeoutMs?: number
  /** The largest gcb stdout this process accepts, in bytes. */
  readonly maxOutputBytes?: number
  /** Most pull requests one snapshot read asks for. */
  readonly snapshotBatchSize?: number
  /** Most pull requests one brief read asks for. */
  readonly briefBatchSize?: number
}

const HOST = /^[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*(?::\d+)?$/u
const MAX_TIMER_MS = 2_147_483_647
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_OUTPUT_BYTES = 8_388_608
const DEFAULT_SNAPSHOT_BATCH_SIZE = 8
const DEFAULT_BRIEF_BATCH_SIZE = 25
const MAX_FORGE_REFS = 100

const positiveInteger = (
  value: number | undefined,
  fallback: number,
  name: string,
  max?: number,
): number => {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved <= 0 || (max !== undefined && resolved > max)) {
    throw new Error(
      `forge-gcb: ${name} must be a positive safe integer${max === undefined ? '' : ` no greater than ${String(max)}`}`,
    )
  }
  return resolved
}

const resolveHosts = (hosts: readonly string[] | undefined): readonly string[] => {
  const list = hosts ?? ['github.com']
  const normalized: string[] = []
  for (const raw of list) {
    const host = raw.trim().toLowerCase()
    if (!HOST.test(host)) {
      throw new Error(`forge-gcb: invalid host ${JSON.stringify(raw)}`)
    }
    if (!normalized.includes(host)) {
      normalized.push(host)
    }
  }
  if (normalized.length === 0) {
    throw new Error('forge-gcb: hosts must name at least one host')
  }
  return normalized
}

/** Validate the plugin configuration and apply its defaults. */
export const resolveOptions = (config: Config = {}): ProviderOptions => {
  const command = (config.gcbCommand ?? 'gcb').trim()
  if (command === '') {
    throw new Error('forge-gcb: gcbCommand must not be empty')
  }
  const account = config.account?.trim()
  return {
    command,
    hosts: resolveHosts(config.hosts),
    ...(account === undefined || account === '' ? {} : { account }),
    timeoutMs: positiveInteger(config.timeoutMs, DEFAULT_TIMEOUT_MS, 'timeoutMs', MAX_TIMER_MS),
    maxOutputBytes: positiveInteger(
      config.maxOutputBytes,
      DEFAULT_MAX_OUTPUT_BYTES,
      'maxOutputBytes',
      MAX_TIMER_MS,
    ),
    snapshotBatchSize: positiveInteger(
      config.snapshotBatchSize,
      DEFAULT_SNAPSHOT_BATCH_SIZE,
      'snapshotBatchSize',
      MAX_FORGE_REFS,
    ),
    briefBatchSize: positiveInteger(
      config.briefBatchSize,
      DEFAULT_BRIEF_BATCH_SIZE,
      'briefBatchSize',
      MAX_FORGE_REFS,
    ),
  }
}

/** The Cordis service this plugin needs; DSH's forge registry provides it. */
export interface ForgeContext {
  readonly forge: { register(provider: ForgeProvider): unknown }
}

export const name = '@idsh/forge-gcb'
export const inject = ['forge']

export const apply = (ctx: ForgeContext, config: Config = {}): void => {
  ctx.forge.register(createProvider(resolveOptions(config)))
}
