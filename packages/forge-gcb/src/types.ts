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

/** Lifecycle state of a change request. */
export type ChangeRequestState = 'open' | 'closed' | 'merged'

/** Normalized outcome of one status check. */
export type CheckState = 'pending' | 'success' | 'failure' | 'neutral' | 'skipped' | 'cancelled'

/** Combined outcome of all checks on the head commit. */
export type ChecksRollup = 'none' | 'pending' | 'success' | 'failure'

/** Whether the change request can merge into its base without conflicts. */
export type Mergeability = 'mergeable' | 'conflicting' | 'unknown'

/** Aggregate review outcome required by the host's merge rules. */
export type ReviewDecision = 'approved' | 'changes-requested' | 'review-required' | 'none'

/** How a merge brings the commits of a change request into its base branch. */
export type MergeMethod = 'merge' | 'squash' | 'rebase'

/** Outcome of a reviewer's latest submitted review. */
export type ReviewVerdict = 'approved' | 'changes-requested' | 'commented' | 'dismissed'

/** One status check reported for the head commit of a change request. */
export interface ChangeRequestCheck {
  readonly name: string
  readonly state: CheckState
  readonly url: string | null
  readonly workflow: string | null
  readonly startedAt: string | null
  readonly completedAt: string | null
  readonly rerun: string | null
}

/** One account or team asked to review a change request, or one that reviewed it. */
export interface ChangeRequestReviewer {
  readonly kind: 'user' | 'bot' | 'team'
  readonly login: string
  readonly avatarUrl: string | null
  readonly requested: boolean
  readonly codeOwner: boolean
  readonly verdict: ReviewVerdict | null
  readonly reviewedSha: string | null
}

/** One issue linked to a change request. */
export interface ChangeRequestIssue {
  readonly repository: ForgeRepository
  readonly number: number
  readonly title: string
  readonly state: 'open' | 'closed'
  readonly url: string
}

/** A DSH `ChangeRequestBrief` mapped from a GitHub-native brief. */
export type ChangeRequestBrief = Readonly<Record<string, unknown>>

/** A DSH `ChangeRequestSnapshot` mapped from a GitHub-native inspect result. */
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

/** Brief reads of a provider, which poll the change requests without a snapshot watcher. */
export interface ForgeBriefsProvider {
  readonly briefBatchSize?: number
  fetchBriefs(
    refs: readonly ChangeRequestRef[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<ChangeRequestKey, ChangeRequestBrief | ForgeFailure>>
}

/** Status reads of a provider's change requests. */
export interface ForgeStatusProvider {
  readonly snapshotBatchSize?: number
  readonly briefs?: ForgeBriefsProvider
  fetch(
    refs: readonly ChangeRequestRef[],
    signal: AbortSignal,
  ): Promise<ReadonlyMap<ChangeRequestKey, ChangeRequestSnapshot | ForgeFailure>>
  fetchChecks?(
    ref: ChangeRequestRef,
    signal: AbortSignal,
  ): Promise<ChangeRequestSnapshot | ForgeFailure>
}

/** Changes a provider makes to a change request itself. */
export interface ForgeActionProvider {
  markReady(ref: ChangeRequestRef, signal: AbortSignal): Promise<ForgeActionFailure | undefined>
  merge(
    ref: ChangeRequestRef,
    request: MergeRequest,
    signal: AbortSignal,
  ): Promise<ForgeActionFailure | undefined>
}

/** Reads of a change request's code. */
export interface ForgeCodeProvider {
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

/** The read-only subset of DSH's `ForgeProvider` this package implements. */
export interface ForgeProvider {
  readonly forge: string
  readonly hosts: readonly string[]
  readonly label: string
  readonly changeRequestNoun: 'pull-request' | 'merge-request'
  readonly status: ForgeStatusProvider
  readonly actions: ForgeActionProvider
  readonly code: ForgeCodeProvider
  repositoryFromRemote(url: string): ForgeRepository | undefined
  changeRequestFromUrl(url: string): ChangeRequestRef | undefined
  changeRequestUrl(ref: ChangeRequestRef): string
  findByHead(
    repository: ForgeRepository,
    branch: string,
    signal: AbortSignal,
  ): Promise<readonly ChangeRequestRef[] | ForgeFailure>
  readiness(host: string, signal: AbortSignal): Promise<ForgeReadiness>
}
