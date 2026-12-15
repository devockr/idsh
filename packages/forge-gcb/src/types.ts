/** The GitHub forge vocabulary this package reads and writes through the DSH forge contract. */

/** Why a read could not produce a result. These codes match DSH's `ForgeFailure.code`. */
export type ForgeFailureCode =
  | 'not-found'
  | 'unauthenticated'
  | 'too-large'
  | 'stale'
  | 'rate-limited'
  | 'unsupported'
  | 'tool-missing'
  | 'unavailable'

/** A failed forge read. */
export interface ForgeFailure {
  readonly code: ForgeFailureCode
  readonly message: string
}

/** Whether the gcb-backed provider can reach one host with its configured identity. */
export interface ForgeReadiness {
  readonly state: 'ready' | 'unauthenticated' | 'tool-missing' | 'unavailable'
  readonly message: string | null
  readonly signIn: { readonly command: string } | null
}

/** One repository on a code host. */
export interface ForgeRepository {
  readonly forge: string
  readonly host: string
  readonly owner: string
  readonly name: string
}

/** One change request of a repository. */
export interface ChangeRequestRef {
  readonly repository: ForgeRepository
  readonly number: number
}

/** Canonical identity of one change request, as DSH's `changeRequestKey` builds it. */
export type ChangeRequestKey = string

/** A DSH `ChangeRequestBrief` read from gcb; fields pass through unchanged. */
export type ChangeRequestBrief = Readonly<Record<string, unknown>>

/** A DSH `ChangeRequestSnapshot` read from gcb; fields pass through unchanged. */
export type ChangeRequestSnapshot = Readonly<Record<string, unknown>>

/** The outcome of an action the provider refuses before reaching a host. */
export interface ForgeActionFailure {
  readonly code: 'unauthenticated' | 'stale' | 'failed' | 'unknown'
  readonly message: string
}

/** The head-stable merge request DSH sends to a provider. */
export interface MergeRequest {
  readonly method: 'merge' | 'squash' | 'rebase'
  readonly headSha: string
}

/** The read-only subset of DSH's `ForgeProvider` this package implements. */
export interface ForgeProvider {
  readonly forge: string
  readonly hosts: readonly string[]
  readonly label: string
  readonly changeRequestNoun: 'pull-request' | 'merge-request'
  readonly snapshotBatchSize: number
  readonly briefBatchSize: number
  repositoryFromRemote(url: string): ForgeRepository | undefined
  changeRequestFromUrl(url: string): ChangeRequestRef | undefined
  changeRequestUrl(ref: ChangeRequestRef): string
  fetch(
    refs: readonly ChangeRequestRef[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<ChangeRequestKey, ChangeRequestSnapshot | ForgeFailure>>
  fetchBriefs(
    refs: readonly ChangeRequestRef[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<ChangeRequestKey, ChangeRequestBrief | ForgeFailure>>
  fetchChecks(
    ref: ChangeRequestRef,
    signal: AbortSignal,
  ): Promise<ChangeRequestSnapshot | ForgeFailure>
  findByHead(
    repository: ForgeRepository,
    branch: string,
    signal: AbortSignal,
  ): Promise<readonly ChangeRequestRef[]>
  readiness(host: string, signal: AbortSignal): Promise<ForgeReadiness>
  markReady(ref: ChangeRequestRef, signal: AbortSignal): Promise<ForgeActionFailure | undefined>
  merge(
    ref: ChangeRequestRef,
    request: MergeRequest,
    signal: AbortSignal,
  ): Promise<ForgeActionFailure | undefined>
  diff(
    ref: ChangeRequestRef,
    headSha: string,
    signal: AbortSignal,
    base?: string,
  ): Promise<string | ForgeFailure>
  fileText(
    ref: ChangeRequestRef,
    commit: string,
    path: string,
    signal: AbortSignal,
  ): Promise<string | ForgeFailure>
  fileUrl(ref: ChangeRequestRef, commit: string, path: string): string
}
