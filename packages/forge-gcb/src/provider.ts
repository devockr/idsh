import { GcbClient, GcbInvocationError, type GcbCommandResult } from './gcb.ts'
import {
  briefOf,
  parseBrief,
  parseInspect,
  snapshotOf,
  type GitHubBrief,
  type GitHubInspect,
} from './github.ts'
import type {
  ChangeRequestBrief,
  ChangeRequestKey,
  ChangeRequestRef,
  ChangeRequestSnapshot,
  ForgeActionFailure,
  ForgeFailure,
  ForgeFailureCode,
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
import { abortReason, arrayOf, isRecord } from './values.ts'

/** Validated settings for one provider registration. */
export interface ProviderOptions {
  readonly command: string
  readonly hosts: readonly string[]
  readonly account?: string
  readonly timeoutMs: number
  readonly maxOutputBytes: number
}

const READ_ONLY_MESSAGE =
  'the gcb gh forge provider is read-only in this build; markReady and merge are not available yet'
const TRUNCATION_WARNING = 'the action output was truncated'

const keyOf = (ref: ChangeRequestRef): ChangeRequestKey =>
  `${ref.repository.forge}:${ref.repository.host}/${ref.repository.owner}/${ref.repository.name}#${String(ref.number)}`.toLowerCase() as ChangeRequestKey

const abortError = (signal: AbortSignal): Error => {
  const reason = abortReason(signal)
  return reason instanceof Error ? reason : new Error('gcb gh request aborted')
}

const firstLine = (value: string): string => value.trim().split('\n')[0]?.trim() ?? ''

const failureCodeFromMessage = (message: string): ForgeFailureCode => {
  const lower = message.toLowerCase()
  if (lower.includes('rate limit') || lower.includes('secondary rate')) {
    return 'rate-limited'
  }
  if (
    lower.includes('not found') ||
    lower.includes('no pull request') ||
    lower.includes('could not resolve')
  ) {
    return 'not-found'
  }
  if (
    lower.includes('not logged in') ||
    lower.includes('authentication') ||
    lower.includes('bad credentials') ||
    lower.includes('401')
  ) {
    return 'unauthenticated'
  }
  if (lower.includes('truncated') || lower.includes('too large') || lower.includes('exceeds')) {
    return 'too-large'
  }
  return 'unavailable'
}

const failureFromResult = (result: GcbCommandResult): ForgeFailure => {
  const message =
    result.stderr.trim() ||
    result.stdout.trim() ||
    `gcb gh exited with code ${String(result.exitCode)}`
  return { code: failureCodeFromMessage(message), message }
}

const failureFromError = (error: unknown): ForgeFailure =>
  error instanceof GcbInvocationError
    ? { code: error.code, message: error.message }
    : { code: 'unavailable', message: error instanceof Error ? error.message : String(error) }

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

type ReadOutcome<T> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly failure: ForgeFailure }

type TextOutcome =
  | { readonly ok: true; readonly stdout: string }
  | { readonly ok: false; readonly failure: ForgeFailure }

/** Create the read-only DSH forge provider backed by `gcb gh` actions. */
export const createProvider = (options: ProviderOptions): ForgeProvider => {
  const client = new GcbClient(options)
  const served = new Set(options.hosts)
  const identity = options.account === undefined ? ['--as-user'] : [`--as-user=${options.account}`]
  const unauthenticatedMessage = (host: string): string =>
    options.account === undefined
      ? `the gcb broker has no authorized GitHub credential for ${host}; authorize the broker's person on the host`
      : `the gcb broker has no authorized GitHub credential for ${host} as ${options.account}; sign in that account on the host or update the configured account`

  const assertHost = (repository: ForgeRepository): string => {
    const host = repositoryHost(repository)
    if (!served.has(host)) {
      throw new Error(`forge-gcb: this provider does not serve ${host}`)
    }
    return host
  }

  const repositoryArgs = (ref: ChangeRequestRef): readonly string[] => {
    const checked = checkedRef(ref)
    const { repository } = checked
    const host = assertHost(repository)
    return ['--repo', `${repository.owner}/${repository.name}`, '--host', host, ...identity]
  }

  const runGh = async (
    args: readonly string[],
    signal: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly result: GcbCommandResult }
    | { readonly ok: false; readonly failure: ForgeFailure }
  > => {
    try {
      const result = await client.run(args, signal)
      if (result.stderr.includes(TRUNCATION_WARNING)) {
        return {
          ok: false,
          failure: { code: 'too-large', message: 'gcb gh action output was truncated' },
        }
      }
      if (result.exitCode !== 0) {
        return { ok: false, failure: failureFromResult(result) }
      }
      return { ok: true, result }
    } catch (error) {
      if (signal.aborted) {
        throw abortError(signal)
      }
      return { ok: false, failure: failureFromError(error) }
    }
  }

  const readInspectData = async <T>(
    ref: ChangeRequestRef,
    brief: boolean,
    signal: AbortSignal,
    parse: (value: unknown) => T,
  ): Promise<ReadOutcome<T>> => {
    const args = [
      'pr',
      'inspect',
      String(ref.number),
      ...repositoryArgs(ref),
      ...(brief ? ['--brief'] : []),
    ]
    const outcome = await runGh(args, signal)
    if (!outcome.ok) {
      return outcome
    }
    try {
      const parsed: unknown = JSON.parse(outcome.result.stdout)
      return { ok: true, data: parse(parsed) }
    } catch (error) {
      return {
        ok: false,
        failure: {
          code: 'unavailable',
          message: `gcb gh pr inspect returned an invalid answer: ${error instanceof Error ? error.message : String(error)}`,
        },
      }
    }
  }

  const readInspect = (
    ref: ChangeRequestRef,
    signal: AbortSignal,
  ): Promise<ReadOutcome<GitHubInspect>> => readInspectData(ref, false, signal, parseInspect)

  const readBrief = (
    ref: ChangeRequestRef,
    signal: AbortSignal,
  ): Promise<ReadOutcome<GitHubBrief>> => readInspectData(ref, true, signal, parseBrief)

  const runText = async (args: readonly string[], signal: AbortSignal): Promise<TextOutcome> => {
    const outcome = await runGh(args, signal)
    if (!outcome.ok) {
      return outcome
    }
    return { ok: true, stdout: outcome.result.stdout }
  }

  const provider: ForgeProvider = {
    forge: 'github',
    hosts: [...served],
    label: 'GitHub',
    changeRequestNoun: 'pull-request',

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

    status: {
      // Each ref is a separate `gcb gh` subprocess; one ref per polling call keeps every part inside
      // DSH's 30-second deadline.
      snapshotBatchSize: 1,

      briefs: {
        briefBatchSize: 1,

        async fetchBriefs(
          refs: readonly ChangeRequestRef[],
          signal: AbortSignal,
        ): Promise<ReadonlyMap<ChangeRequestKey, ChangeRequestBrief | ForgeFailure>> {
          signal.throwIfAborted()
          const results = new Map<ChangeRequestKey, ChangeRequestBrief | ForgeFailure>()
          for (const ref of refs) {
            signal.throwIfAborted()
            const key = keyOf(ref)
            const outcome = await readBrief(ref, signal)
            if (!outcome.ok) {
              results.set(key, outcome.failure)
              continue
            }
            results.set(key, briefOf(checkedRef(ref), outcome.data))
          }
          return results
        },
      },

      async fetch(
        refs: readonly ChangeRequestRef[],
        signal: AbortSignal,
      ): Promise<ReadonlyMap<ChangeRequestKey, ChangeRequestSnapshot | ForgeFailure>> {
        signal.throwIfAborted()
        const results = new Map<ChangeRequestKey, ChangeRequestSnapshot | ForgeFailure>()
        for (const ref of refs) {
          signal.throwIfAborted()
          const key = keyOf(ref)
          const outcome = await readInspect(ref, signal)
          if (!outcome.ok) {
            results.set(key, outcome.failure)
            continue
          }
          results.set(key, snapshotOf(checkedRef(ref), outcome.data))
        }
        return results
      },

      async fetchChecks(
        ref: ChangeRequestRef,
        signal: AbortSignal,
      ): Promise<ChangeRequestSnapshot | ForgeFailure> {
        signal.throwIfAborted()
        const outcome = await readInspect(ref, signal)
        if (!outcome.ok) {
          return outcome.failure
        }
        return snapshotOf(checkedRef(ref), outcome.data)
      },
    },

    async findByHead(
      repository: ForgeRepository,
      branch: string,
      signal: AbortSignal,
    ): Promise<readonly ChangeRequestRef[] | ForgeFailure> {
      signal.throwIfAborted()
      const host = repositoryHost(repository)
      if (!served.has(host)) {
        return { code: 'unavailable', message: `forge-gcb: this provider does not serve ${host}` }
      }
      if (!isSegment(repository.owner) || !isSegment(repository.name)) {
        throw new Error(
          `forge-gcb: invalid repository ${JSON.stringify(`${repository.owner}/${repository.name}`)}`,
        )
      }
      if (branch.trim() === '') {
        throw new Error('forge-gcb: branch must not be empty')
      }
      const args = [
        'pr',
        'list',
        '--repo',
        `${repository.owner}/${repository.name}`,
        '--host',
        host,
        '--head',
        branch,
        '--state',
        'open',
        '--limit',
        '100',
        '--json',
        'number,headRefName,headRefOid,isCrossRepository',
        ...identity,
      ]
      const outcome = await runGh(args, signal)
      if (!outcome.ok) {
        return outcome.failure
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(outcome.result.stdout)
      } catch {
        return { code: 'unavailable', message: 'gcb gh pr list returned invalid JSON' }
      }
      const items = arrayOf(parsed)
      if (items === undefined) {
        return { code: 'unavailable', message: 'gcb gh pr list returned an invalid list' }
      }
      const found: ChangeRequestRef[] = []
      for (const item of items) {
        if (!isRecord(item)) {
          return {
            code: 'unavailable',
            message: 'gcb gh pr list returned an invalid pull request entry',
          }
        }
        const number = checkedNumber(item.number)
        if (number === undefined) {
          return {
            code: 'unavailable',
            message: 'gcb gh pr list returned an invalid pull request number',
          }
        }
        if (item.isCrossRepository === true) {
          continue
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
      let result: GcbCommandResult
      try {
        result = await client.run(['auth', 'status', '--hostname', normalized, ...identity], signal)
      } catch (error) {
        if (signal.aborted) {
          throw abortError(signal)
        }
        if (error instanceof GcbInvocationError) {
          return {
            state: error.code === 'tool-missing' ? 'tool-missing' : 'unavailable',
            message: error.message,
            signIn: null,
          }
        }
        return {
          state: 'unavailable',
          message: error instanceof Error ? error.message : String(error),
          signIn: null,
        }
      }
      if (result.exitCode === 0) {
        return { state: 'ready', message: null, signIn: null }
      }
      const message =
        firstLine(result.stderr) ||
        firstLine(result.stdout) ||
        `gh is not signed in to ${normalized}`
      const lower = `${result.stderr}\n${result.stdout}`.toLowerCase()
      if (
        lower.includes('not logged in') ||
        lower.includes('no accounts') ||
        lower.includes('authenticate') ||
        lower.includes('failed to log in') ||
        lower.includes('no gh config') ||
        lower.includes('is logged in as') ||
        lower.includes('gh auth login') ||
        lower.includes('bad credentials') ||
        lower.includes('401')
      ) {
        return {
          state: 'unauthenticated',
          message: unauthenticatedMessage(normalized),
          signIn: null,
        }
      }
      if (
        lower.includes('not found') ||
        lower.includes('command not found') ||
        lower.includes('executable file not found') ||
        lower.includes('gh was not found')
      ) {
        return { state: 'tool-missing', message, signIn: null }
      }
      return { state: 'unavailable', message, signIn: null }
    },

    actions: {
      markReady(): Promise<ForgeActionFailure | undefined> {
        return Promise.resolve({ code: 'failed', message: READ_ONLY_MESSAGE })
      },

      merge(): Promise<ForgeActionFailure | undefined> {
        return Promise.resolve({ code: 'failed', message: READ_ONLY_MESSAGE })
      },
    },

    code: {
      async diff(
        ref: ChangeRequestRef,
        headSha: string,
        signal: AbortSignal,
        _base?: string,
      ): Promise<string | ForgeFailure> {
        signal.throwIfAborted()
        if (headSha.trim() === '') {
          throw new Error('forge-gcb: head commit must not be empty')
        }
        const current = await readInspect(ref, signal)
        if (!current.ok) {
          return current.failure
        }
        if (current.data.headRefOid.toLowerCase() !== headSha.toLowerCase()) {
          return {
            code: 'stale',
            message: `the pull request head moved from ${headSha} to ${current.data.headRefOid}`,
          }
        }
        const args = [
          'repo',
          'compare',
          ...repositoryArgs(ref),
          '--base',
          current.data.baseRefOid,
          '--head',
          headSha,
        ]
        const outcome = await runText(args, signal)
        if (!outcome.ok) {
          return outcome.failure
        }
        return outcome.stdout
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
        const args = ['repo', 'file', ...repositoryArgs(ref), '--ref', commit, '--path', path]
        const outcome = await runText(args, signal)
        if (!outcome.ok) {
          return outcome.failure
        }
        return outcome.stdout
      },

      fileUrl(ref: ChangeRequestRef, commit: string, path: string): string {
        return fileUrl(ref, commit, path)
      },
    },
  }

  return provider
}
