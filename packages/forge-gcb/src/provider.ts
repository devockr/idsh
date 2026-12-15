import { GcbClient, GcbInvocationError, type GcbResult } from './gcb.ts'
import type {
  ChangeRequestBrief,
  ChangeRequestKey,
  ChangeRequestRef,
  ChangeRequestSnapshot,
  ForgeActionFailure,
  ForgeFailure,
  ForgeProvider,
  ForgeReadiness,
  ForgeRepository,
} from './types.ts'
import {
  changeRequestUrl,
  fileUrl,
  isSegment,
  parsePullRequestUrl,
  parseRemoteUrl,
  repositoryHost,
} from './url.ts'
import { abortReason, arrayOf, asFailure, isRecord } from './values.ts'

/** Validated settings for one provider registration. */
export interface ProviderOptions {
  readonly command: string
  readonly hosts: readonly string[]
  readonly account?: string
  readonly timeoutMs: number
  readonly maxOutputBytes: number
  readonly snapshotBatchSize: number
  readonly briefBatchSize: number
}

const READ_ONLY_MESSAGE =
  'the gcb forge provider is read-only in this build; markReady and merge are not available yet'

const keyOf = (ref: ChangeRequestRef): ChangeRequestKey =>
  `${ref.repository.forge}:${ref.repository.host}/${ref.repository.owner}/${ref.repository.name}#${String(ref.number)}`.toLowerCase()

const failureOf = (error: unknown): ForgeFailure =>
  error instanceof GcbInvocationError
    ? { code: error.code, message: error.message }
    : { code: 'unavailable', message: error instanceof Error ? error.message : String(error) }

const normalizeFailure = (value: unknown): ForgeFailure =>
  asFailure(value) ?? { code: 'unavailable', message: 'gcb returned an invalid failure' }

const checkedRef = (ref: ChangeRequestRef): ChangeRequestRef => {
  const { repository } = ref
  if (!isSegment(repository.owner) || !isSegment(repository.name)) {
    throw new Error(
      `forge-gcb: invalid repository ${JSON.stringify(`${repository.owner}/${repository.name}`)}`,
    )
  }
  if (!Number.isSafeInteger(ref.number) || ref.number <= 0) {
    throw new Error(`forge-gcb: invalid pull request number ${String(ref.number)}`)
  }
  return ref
}

const checkedNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined

const resultsOf = (value: unknown): readonly unknown[] | undefined => {
  if (!isRecord(value)) {
    return undefined
  }
  return arrayOf(value.results)
}

const readinessOf = (value: unknown): ForgeReadiness | undefined => {
  if (!isRecord(value) || typeof value.state !== 'string') {
    return undefined
  }
  if (
    value.state !== 'ready' &&
    value.state !== 'unauthenticated' &&
    value.state !== 'tool-missing' &&
    value.state !== 'unavailable'
  ) {
    return undefined
  }
  if (value.message !== null && typeof value.message !== 'string') {
    return undefined
  }
  let signIn: { readonly command: string } | null = null
  if (value.signIn !== null) {
    if (!isRecord(value.signIn) || typeof value.signIn.command !== 'string') {
      return undefined
    }
    signIn = { command: value.signIn.command }
  }
  return { state: value.state, message: value.message, signIn }
}

const readinessFromFailure = (failure: ForgeFailure): ForgeReadiness => ({
  state:
    failure.code === 'unauthenticated'
      ? 'unauthenticated'
      : failure.code === 'tool-missing'
        ? 'tool-missing'
        : 'unavailable',
  message: failure.message,
  signIn: null,
})

/** Create the read-only DSH forge provider backed by `gcb forge`. */
export const createProvider = (options: ProviderOptions): ForgeProvider => {
  const client = new GcbClient(options)
  const served = new Set(options.hosts)

  const assertHost = (repository: ForgeRepository): string => {
    const host = repositoryHost(repository)
    if (!served.has(host)) {
      throw new Error(`forge-gcb: this provider does not serve ${host}`)
    }
    return host
  }

  const wireRef = (ref: ChangeRequestRef): Readonly<Record<string, unknown>> => {
    const checked = checkedRef(ref)
    const { repository } = checked
    return {
      repository: {
        forge: 'github',
        host: assertHost(repository),
        owner: repository.owner,
        name: repository.name,
      },
      number: checked.number,
    }
  }

  const call = async <T>(
    operation: string,
    request: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<GcbResult<T>> => {
    try {
      return await client.request<T>(operation, request, signal)
    } catch (error) {
      if (signal.aborted) {
        const reason = abortReason(signal)
        throw reason instanceof Error ? reason : new Error('gcb forge request aborted')
      }
      return { ok: false, error: failureOf(error) }
    }
  }

  const readResults = async <T extends ChangeRequestBrief | ChangeRequestSnapshot>(
    operation: 'briefs' | 'snapshots',
    refs: readonly ChangeRequestRef[],
    signal: AbortSignal,
    field: 'brief' | 'snapshot',
  ): Promise<ReadonlyMap<ChangeRequestKey, T | ForgeFailure>> => {
    const results = new Map<ChangeRequestKey, T | ForgeFailure>()
    if (refs.length === 0) {
      return results
    }
    const failAll = (failure: ForgeFailure): void => {
      for (const ref of refs) {
        results.set(keyOf(ref), failure)
      }
    }
    const response = await call<unknown>(operation, { refs: refs.map(ref => wireRef(ref)) }, signal)
    if (!response.ok) {
      failAll(normalizeFailure(response.error))
      return results
    }
    const entries = resultsOf(response.result)
    if (entries === undefined || entries.length !== refs.length) {
      failAll({ code: 'unavailable', message: `gcb returned an invalid ${operation} result` })
      return results
    }
    for (const [index, ref] of refs.entries()) {
      const entry = entries[index]
      const key = keyOf(ref)
      if (isRecord(entry) && isRecord(entry[field])) {
        results.set(key, entry[field] as T)
      } else if (isRecord(entry) && 'failure' in entry) {
        results.set(key, normalizeFailure(entry.failure))
      } else {
        results.set(key, {
          code: 'unavailable',
          message: `gcb returned an invalid ${operation} entry`,
        })
      }
    }
    return results
  }

  const provider: ForgeProvider = {
    forge: 'github',
    hosts: [...served],
    label: 'GitHub',
    changeRequestNoun: 'pull-request',
    snapshotBatchSize: options.snapshotBatchSize,
    briefBatchSize: options.briefBatchSize,

    repositoryFromRemote(url: string): ForgeRepository | undefined {
      const parsed = parseRemoteUrl(url)
      if (parsed === undefined || !served.has(parsed.host)) {
        return undefined
      }
      return { forge: 'github', ...parsed }
    },

    changeRequestFromUrl(url: string): ChangeRequestRef | undefined {
      const parsed = parsePullRequestUrl(url)
      if (parsed === undefined || !served.has(parsed.host)) {
        return undefined
      }
      return {
        repository: {
          forge: 'github',
          host: parsed.host,
          owner: parsed.owner,
          name: parsed.name,
        },
        number: parsed.number,
      }
    },

    changeRequestUrl(ref: ChangeRequestRef): string {
      return changeRequestUrl(ref)
    },

    async fetch(
      refs: readonly ChangeRequestRef[],
      signal: AbortSignal,
    ): Promise<ReadonlyMap<ChangeRequestKey, ChangeRequestSnapshot | ForgeFailure>> {
      signal.throwIfAborted()
      return readResults<ChangeRequestSnapshot>('snapshots', refs, signal, 'snapshot')
    },

    async fetchBriefs(
      refs: readonly ChangeRequestRef[],
      signal: AbortSignal,
    ): Promise<ReadonlyMap<ChangeRequestKey, ChangeRequestBrief | ForgeFailure>> {
      signal.throwIfAborted()
      return readResults<ChangeRequestBrief>('briefs', refs, signal, 'brief')
    },

    async fetchChecks(
      ref: ChangeRequestRef,
      signal: AbortSignal,
    ): Promise<ChangeRequestSnapshot | ForgeFailure> {
      signal.throwIfAborted()
      const results = await readResults<ChangeRequestSnapshot>(
        'snapshots',
        [ref],
        signal,
        'snapshot',
      )
      const result = results.get(keyOf(ref))
      if (result === undefined) {
        return { code: 'unavailable', message: 'gcb returned no snapshot' }
      }
      return result
    },

    async findByHead(
      repository: ForgeRepository,
      branch: string,
      signal: AbortSignal,
    ): Promise<readonly ChangeRequestRef[]> {
      signal.throwIfAborted()
      const host = assertHost(repository)
      if (!isSegment(repository.owner) || !isSegment(repository.name)) {
        throw new Error(
          `forge-gcb: invalid repository ${JSON.stringify(`${repository.owner}/${repository.name}`)}`,
        )
      }
      if (branch.trim() === '') {
        throw new Error('forge-gcb: branch must not be empty')
      }
      const response = await call<unknown>(
        'findByHead',
        { repository: { host, owner: repository.owner, name: repository.name }, branch },
        signal,
      )
      if (!response.ok) {
        throw new Error(normalizeFailure(response.error).message)
      }
      if (!isRecord(response.result)) {
        throw new Error('gcb returned an invalid head lookup result')
      }
      const refs = arrayOf(response.result.refs)
      if (refs === undefined) {
        throw new Error('gcb returned an invalid head lookup result')
      }
      const found: ChangeRequestRef[] = []
      for (const item of refs) {
        const number = isRecord(item) ? checkedNumber(item.number) : undefined
        if (number === undefined) {
          throw new Error('gcb returned an invalid pull request reference')
        }
        found.push({
          repository: {
            forge: 'github',
            host,
            owner: repository.owner,
            name: repository.name,
          },
          number,
        })
      }
      return found
    },

    async readiness(host: string, signal: AbortSignal): Promise<ForgeReadiness> {
      signal.throwIfAborted()
      const normalized = host.trim().toLowerCase()
      if (!served.has(normalized)) {
        return {
          state: 'unavailable',
          message: `forge-gcb: this provider does not serve ${host}`,
          signIn: null,
        }
      }
      const response = await call<unknown>('readiness', { host: normalized }, signal)
      if (!response.ok) {
        return readinessFromFailure(normalizeFailure(response.error))
      }
      return (
        readinessOf(response.result) ?? {
          state: 'unavailable',
          message: 'gcb returned an invalid readiness result',
          signIn: null,
        }
      )
    },

    markReady(): Promise<ForgeActionFailure | undefined> {
      return Promise.resolve({ code: 'failed', message: READ_ONLY_MESSAGE })
    },

    merge(): Promise<ForgeActionFailure | undefined> {
      return Promise.resolve({ code: 'failed', message: READ_ONLY_MESSAGE })
    },

    async diff(
      ref: ChangeRequestRef,
      headSha: string,
      signal: AbortSignal,
      base?: string,
    ): Promise<string | ForgeFailure> {
      signal.throwIfAborted()
      if (headSha.trim() === '' || (base !== undefined && base.trim() === '')) {
        throw new Error('forge-gcb: commit must not be empty')
      }
      const request: Record<string, unknown> = { ref: wireRef(ref), headSha }
      if (base !== undefined) {
        request.base = base
      }
      const response = await call<unknown>('diff', request, signal)
      if (!response.ok) {
        return normalizeFailure(response.error)
      }
      if (!isRecord(response.result) || typeof response.result.patch !== 'string') {
        return { code: 'unavailable', message: 'gcb returned an invalid diff result' }
      }
      return response.result.patch
    },

    async fileText(
      ref: ChangeRequestRef,
      commit: string,
      path: string,
      signal: AbortSignal,
    ): Promise<string | ForgeFailure> {
      signal.throwIfAborted()
      if (commit.trim() === '' || path === '') {
        throw new Error('forge-gcb: commit and path must not be empty')
      }
      const response = await call<unknown>('fileText', { ref: wireRef(ref), commit, path }, signal)
      if (!response.ok) {
        return normalizeFailure(response.error)
      }
      if (!isRecord(response.result) || typeof response.result.text !== 'string') {
        return { code: 'unavailable', message: 'gcb returned an invalid file result' }
      }
      return response.result.text
    },

    fileUrl(ref: ChangeRequestRef, commit: string, path: string): string {
      return fileUrl(ref, commit, path)
    },
  }

  return provider
}
