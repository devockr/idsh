import type {
  ChangeRequestBrief,
  ChangeRequestCheck,
  ChangeRequestIssue,
  ChangeRequestRef,
  ChangeRequestReviewer,
  ChangeRequestSnapshot,
  ChecksRollup,
  ForgeCheckId,
  Mergeability,
  MergeMethod,
  ReviewDecision,
  ReviewVerdict,
} from './types.ts'
import { arrayOf, isRecord } from './values.ts'

/** A reviewer as gcb gh pr inspect reports it (GitHub's own review states). */
export interface GitHubReviewer {
  readonly kind: 'user' | 'bot' | 'team'
  readonly login: string
  readonly avatarUrl: string | null
  readonly requested: boolean
  readonly codeOwner: boolean
  readonly verdict: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | null
  readonly reviewedSha: string | null
}

/** One GitHub check as gcb gh pr inspect reports it. */
export type GitHubCheck =
  | {
      readonly kind: 'check_run'
      readonly name: string
      readonly status: string
      readonly conclusion: string | null
      readonly url: string | null
      readonly workflow: string | null
      readonly startedAt: string | null
      readonly completedAt: string | null
      readonly workflowRunId: number | null
    }
  | {
      readonly kind: 'status'
      readonly name: string
      readonly state: string
      readonly url: string | null
    }

/** One closing issue as gcb gh pr inspect reports it. */
export interface GitHubClosingIssue {
  readonly repository: { readonly owner: string; readonly name: string }
  readonly number: number
  readonly title: string
  readonly state: 'OPEN' | 'CLOSED'
  readonly url: string
}

/** The GitHub-native PR snapshot returned by `gcb gh pr inspect`. */
export interface GitHubInspect {
  readonly number: number
  readonly url: string
  readonly title: string
  readonly state: 'OPEN' | 'CLOSED' | 'MERGED'
  readonly isDraft: boolean
  readonly headRefName: string
  readonly headRefOid: string
  readonly baseRefName: string
  readonly baseRefOid: string
  readonly additions: number
  readonly deletions: number
  readonly mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
  readonly mergeStateStatus: string
  readonly mergeReady: boolean
  readonly mergeMethods: readonly ('MERGE' | 'SQUASH' | 'REBASE')[]
  readonly branchUpdates: readonly ('merge' | 'rebase')[]
  readonly reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null
  readonly author: { readonly login: string; readonly avatarUrl: string | null } | null
  readonly reviewers: readonly GitHubReviewer[]
  readonly reviewersTruncated: boolean
  readonly checks: readonly GitHubCheck[]
  readonly checksSummary: ChecksRollup
  readonly checksTruncated: boolean
  readonly reviewThreads: {
    readonly total: number
    readonly unresolved: number
    readonly truncated: boolean
  }
  readonly canRequestReviews: boolean
  readonly canRerunChecks: boolean
  readonly closingIssues: readonly GitHubClosingIssue[]
  readonly closingIssuesTruncated: boolean
  readonly updatedAt: string
  readonly closedAt: string | null
}

/** The brief subset returned by `gcb gh pr inspect --brief`. */
export interface GitHubBrief {
  readonly number: number
  readonly url: string
  readonly title: string
  readonly state: 'OPEN' | 'CLOSED' | 'MERGED'
  readonly isDraft: boolean
  readonly headRefOid: string
  readonly mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
  readonly reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null
  readonly checksSummary: ChecksRollup
}

const recordOf = (value: unknown, what: string): Record<string, unknown> => {
  if (!isRecord(value)) {
    throw new Error(`gcb returned an invalid ${what}`)
  }
  return value
}

const stringOf = (record: Record<string, unknown>, key: string, what: string): string => {
  const value = record[key]
  if (typeof value !== 'string') {
    throw new Error(`gcb returned an invalid ${what}.${key}`)
  }
  return value
}

const nullableStringOf = (
  record: Record<string, unknown>,
  key: string,
  what: string,
): string | null => {
  const value = record[key]
  if (value === null || value === undefined) {
    return null
  }
  if (typeof value !== 'string') {
    throw new Error(`gcb returned an invalid ${what}.${key}`)
  }
  return value
}

const numberOrNull = (
  record: Record<string, unknown>,
  key: string,
  what: string,
): number | null => {
  const value = record[key]
  if (value === null || value === undefined) {
    return null
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new Error(`gcb returned an invalid ${what}.${key}`)
  }
  return value
}

const numberField = (record: Record<string, unknown>, key: string, what: string): number => {
  const value = numberOrNull(record, key, what)
  if (value === null) {
    throw new Error(`gcb returned an invalid ${what}.${key}`)
  }
  return value
}

const booleanField = (record: Record<string, unknown>, key: string, what: string): boolean => {
  const value = record[key]
  if (typeof value !== 'boolean') {
    throw new Error(`gcb returned an invalid ${what}.${key}`)
  }
  return value
}

const arrayOfRecords = (
  record: Record<string, unknown>,
  key: string,
  what: string,
): readonly Record<string, unknown>[] => {
  const items = arrayOf(record[key])
  if (items === undefined) {
    throw new Error(`gcb returned an invalid ${what}.${key}`)
  }
  return items.map(item => recordOf(item, `${what}.${key}[]`))
}

const stateOf = (value: string): 'open' | 'closed' | 'merged' => {
  switch (value) {
    case 'OPEN':
      return 'open'
    case 'CLOSED':
      return 'closed'
    case 'MERGED':
      return 'merged'
    default:
      throw new Error(`gcb returned an unknown pull request state ${JSON.stringify(value)}`)
  }
}

const mergeableOf = (value: unknown): 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' => {
  if (value === 'MERGEABLE' || value === 'CONFLICTING' || value === 'UNKNOWN') {
    return value
  }
  throw new Error('gcb returned an unknown pull request mergeable state')
}

const reviewDecisionOf = (
  value: unknown,
): 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null => {
  if (value === null || value === undefined) {
    return null
  }
  if (value === 'APPROVED' || value === 'CHANGES_REQUESTED' || value === 'REVIEW_REQUIRED') {
    return value
  }
  throw new Error('gcb returned an unknown pull request review decision')
}

const checksSummaryOf = (value: unknown): ChecksRollup => {
  if (value === 'none' || value === 'pending' || value === 'success' || value === 'failure') {
    return value
  }
  throw new Error('gcb returned an unknown checks summary')
}

const mergeMethodsOf = (value: unknown): readonly ('MERGE' | 'SQUASH' | 'REBASE')[] => {
  const items = arrayOf(value)
  if (items === undefined) {
    throw new Error('gcb returned an invalid mergeMethods list')
  }
  return items.map(item => {
    if (item === 'MERGE' || item === 'SQUASH' || item === 'REBASE') {
      return item
    }
    throw new Error('gcb returned an unknown merge method')
  })
}

const branchUpdatesOf = (value: unknown): readonly ('merge' | 'rebase')[] => {
  const items = arrayOf(value)
  if (items === undefined) {
    throw new Error('gcb returned an invalid branchUpdates list')
  }
  return items.map(item => {
    if (item === 'merge' || item === 'rebase') {
      return item
    }
    throw new Error('gcb returned an unknown branch update method')
  })
}

const parseAuthor = (value: unknown): GitHubInspect['author'] => {
  if (value === null || value === undefined) {
    return null
  }
  const record = recordOf(value, 'author')
  return {
    login: stringOf(record, 'login', 'author'),
    avatarUrl: nullableStringOf(record, 'avatarUrl', 'author'),
  }
}

const parseReviewer = (value: unknown): GitHubReviewer => {
  const record = recordOf(value, 'reviewer')
  const kind = record.kind
  if (kind !== 'user' && kind !== 'bot' && kind !== 'team') {
    throw new Error('gcb returned an unknown reviewer kind')
  }
  const verdict = record.verdict
  if (
    verdict !== null &&
    verdict !== undefined &&
    verdict !== 'APPROVED' &&
    verdict !== 'CHANGES_REQUESTED' &&
    verdict !== 'COMMENTED' &&
    verdict !== 'DISMISSED'
  ) {
    throw new Error('gcb returned an unknown reviewer verdict')
  }
  return {
    kind,
    login: stringOf(record, 'login', 'reviewer'),
    avatarUrl: nullableStringOf(record, 'avatarUrl', 'reviewer'),
    requested: booleanField(record, 'requested', 'reviewer'),
    codeOwner: booleanField(record, 'codeOwner', 'reviewer'),
    verdict: verdict ?? null,
    reviewedSha: nullableStringOf(record, 'reviewedSha', 'reviewer'),
  }
}

const parseCheck = (value: unknown): GitHubCheck => {
  const record = recordOf(value, 'check')
  const kind = record.kind
  if (kind === 'check_run') {
    return {
      kind,
      name: stringOf(record, 'name', 'check'),
      status: stringOf(record, 'status', 'check'),
      conclusion: nullableStringOf(record, 'conclusion', 'check'),
      url: nullableStringOf(record, 'url', 'check'),
      workflow: nullableStringOf(record, 'workflow', 'check'),
      startedAt: nullableStringOf(record, 'startedAt', 'check'),
      completedAt: nullableStringOf(record, 'completedAt', 'check'),
      workflowRunId: numberOrNull(record, 'workflowRunId', 'check'),
    }
  }
  if (kind === 'status') {
    return {
      kind,
      name: stringOf(record, 'name', 'check'),
      state: stringOf(record, 'state', 'check'),
      url: nullableStringOf(record, 'url', 'check'),
    }
  }
  throw new Error('gcb returned an unknown check kind')
}

const parseClosingIssue = (value: unknown): GitHubClosingIssue => {
  const record = recordOf(value, 'closing issue')
  const repository = recordOf(record.repository, 'closing issue repository')
  const state = record.state
  if (state !== 'OPEN' && state !== 'CLOSED') {
    throw new Error('gcb returned an unknown closing issue state')
  }
  return {
    repository: {
      owner: stringOf(repository, 'owner', 'closing issue repository'),
      name: stringOf(repository, 'name', 'closing issue repository'),
    },
    number: numberField(record, 'number', 'closing issue'),
    title: stringOf(record, 'title', 'closing issue'),
    state,
    url: stringOf(record, 'url', 'closing issue'),
  }
}

/** Parse and validate the JSON printed by `gcb gh pr inspect`. */
export const parseInspect = (value: unknown): GitHubInspect => {
  const record = recordOf(value, 'pull request inspect result')
  const state = record.state
  if (state !== 'OPEN' && state !== 'CLOSED' && state !== 'MERGED') {
    throw new Error('gcb returned an unknown pull request state')
  }
  const threads = recordOf(record.reviewThreads, 'reviewThreads')
  return {
    number: numberField(record, 'number', 'pull request'),
    url: stringOf(record, 'url', 'pull request'),
    title: stringOf(record, 'title', 'pull request'),
    state,
    isDraft: booleanField(record, 'isDraft', 'pull request'),
    headRefName: stringOf(record, 'headRefName', 'pull request'),
    headRefOid: stringOf(record, 'headRefOid', 'pull request'),
    baseRefName: stringOf(record, 'baseRefName', 'pull request'),
    baseRefOid: stringOf(record, 'baseRefOid', 'pull request'),
    additions: numberField(record, 'additions', 'pull request'),
    deletions: numberField(record, 'deletions', 'pull request'),
    mergeable: mergeableOf(record.mergeable),
    mergeStateStatus: stringOf(record, 'mergeStateStatus', 'pull request'),
    mergeReady: booleanField(record, 'mergeReady', 'pull request'),
    mergeMethods: mergeMethodsOf(record.mergeMethods),
    branchUpdates: branchUpdatesOf(record.branchUpdates),
    reviewDecision: reviewDecisionOf(record.reviewDecision),
    author: parseAuthor(record.author),
    reviewers: arrayOfRecords(record, 'reviewers', 'pull request').map(parseReviewer),
    reviewersTruncated: booleanField(record, 'reviewersTruncated', 'pull request'),
    checks: arrayOfRecords(record, 'checks', 'pull request').map(parseCheck),
    checksSummary: checksSummaryOf(record.checksSummary),
    checksTruncated: booleanField(record, 'checksTruncated', 'pull request'),
    reviewThreads: {
      total: numberField(threads, 'total', 'reviewThreads'),
      unresolved: numberField(threads, 'unresolved', 'reviewThreads'),
      truncated: booleanField(threads, 'truncated', 'reviewThreads'),
    },
    canRequestReviews: booleanField(record, 'canRequestReviews', 'pull request'),
    canRerunChecks: booleanField(record, 'canRerunChecks', 'pull request'),
    closingIssues: arrayOfRecords(record, 'closingIssues', 'pull request').map(parseClosingIssue),
    closingIssuesTruncated: booleanField(record, 'closingIssuesTruncated', 'pull request'),
    updatedAt: stringOf(record, 'updatedAt', 'pull request'),
    closedAt: nullableStringOf(record, 'closedAt', 'pull request'),
  }
}

/** Parse and validate the JSON printed by `gcb gh pr inspect --brief`. */
export const parseBrief = (value: unknown): GitHubBrief => {
  const record = recordOf(value, 'pull request brief result')
  const state = record.state
  if (state !== 'OPEN' && state !== 'CLOSED' && state !== 'MERGED') {
    throw new Error('gcb returned an unknown pull request state')
  }
  return {
    number: numberField(record, 'number', 'pull request'),
    url: stringOf(record, 'url', 'pull request'),
    title: stringOf(record, 'title', 'pull request'),
    state,
    isDraft: booleanField(record, 'isDraft', 'pull request'),
    headRefOid: stringOf(record, 'headRefOid', 'pull request'),
    mergeable: mergeableOf(record.mergeable),
    reviewDecision: reviewDecisionOf(record.reviewDecision),
    checksSummary: checksSummaryOf(record.checksSummary),
  }
}

const mergeabilityValue = (value: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'): Mergeability => {
  switch (value) {
    case 'MERGEABLE':
      return 'mergeable'
    case 'CONFLICTING':
      return 'conflicting'
    default:
      return 'unknown'
  }
}

const reviewDecisionValue = (
  value: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null,
): ReviewDecision => {
  switch (value) {
    case 'APPROVED':
      return 'approved'
    case 'CHANGES_REQUESTED':
      return 'changes-requested'
    case 'REVIEW_REQUIRED':
      return 'review-required'
    default:
      return 'none'
  }
}

const verdictValue = (
  value: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED',
): ReviewVerdict => {
  switch (value) {
    case 'APPROVED':
      return 'approved'
    case 'CHANGES_REQUESTED':
      return 'changes-requested'
    case 'COMMENTED':
      return 'commented'
    default:
      return 'dismissed'
  }
}

const mergeMethodValue = (value: 'MERGE' | 'SQUASH' | 'REBASE'): MergeMethod =>
  value.toLowerCase() as MergeMethod

const checkStateOfRun = (
  status: string,
  conclusion: string | null,
): ChangeRequestCheck['state'] => {
  if (status !== 'COMPLETED') {
    return 'pending'
  }
  switch (conclusion) {
    case 'SUCCESS':
      return 'success'
    case 'ACTION_REQUIRED':
    case 'FAILURE':
    case 'TIMED_OUT':
    case 'STARTUP_FAILURE':
      return 'failure'
    case 'CANCELLED':
      return 'cancelled'
    case 'SKIPPED':
      return 'skipped'
    case 'NEUTRAL':
      return 'neutral'
    default:
      return 'pending'
  }
}

const checkStateOfStatus = (state: string): ChangeRequestCheck['state'] => {
  switch (state) {
    case 'SUCCESS':
      return 'success'
    case 'FAILURE':
    case 'ERROR':
      return 'failure'
    default:
      return 'pending'
  }
}

const checkOf = (check: GitHubCheck): ChangeRequestCheck => {
  if (check.kind === 'check_run') {
    return {
      name: check.name,
      state: checkStateOfRun(check.status, check.conclusion),
      url: check.url,
      workflow: check.workflow,
      startedAt: check.startedAt,
      completedAt: check.completedAt,
      rerun:
        check.workflowRunId === null
          ? null
          : (`actions:${String(check.workflowRunId)}` as ForgeCheckId),
    }
  }
  return {
    name: check.name,
    state: checkStateOfStatus(check.state),
    url: check.url,
    workflow: null,
    startedAt: null,
    completedAt: null,
    rerun: null,
  }
}

const reviewerOf = (reviewer: GitHubReviewer): ChangeRequestReviewer => ({
  kind: reviewer.kind,
  login: reviewer.login,
  avatarUrl: reviewer.avatarUrl,
  requested: reviewer.requested,
  codeOwner: reviewer.codeOwner,
  verdict: reviewer.verdict === null ? null : verdictValue(reviewer.verdict),
  reviewedSha: reviewer.reviewedSha,
})

const closingIssueOf = (ref: ChangeRequestRef, issue: GitHubClosingIssue): ChangeRequestIssue => ({
  repository: {
    forge: ref.repository.forge,
    host: ref.repository.host,
    owner: issue.repository.owner,
    name: issue.repository.name,
  },
  number: issue.number,
  title: issue.title,
  state: issue.state === 'OPEN' ? 'open' : 'closed',
  url: issue.url,
})

/** Map one GitHub-native inspect result to DSH's snapshot shape. */
export const snapshotOf = (ref: ChangeRequestRef, data: GitHubInspect): ChangeRequestSnapshot => ({
  ref,
  url: data.url,
  title: data.title,
  state: stateOf(data.state),
  draft: data.isDraft,
  author: data.author?.login ?? null,
  headBranch: data.headRefName,
  headSha: data.headRefOid,
  baseBranch: data.baseRefName,
  baseSha: data.baseRefOid,
  additions: data.additions,
  deletions: data.deletions,
  mergeability: mergeabilityValue(data.mergeable),
  mergeReady: data.mergeReady,
  mergeMethods: data.mergeMethods.map(mergeMethodValue),
  branchUpdates: data.branchUpdates,
  reviewDecision: reviewDecisionValue(data.reviewDecision),
  reviewers: data.reviewers.map(reviewerOf),
  reviewersTruncated: data.reviewersTruncated,
  canRequestReviews: data.canRequestReviews,
  checks: data.checks.map(checkOf),
  checksRollup: data.checksSummary,
  checksTruncated: data.checksTruncated,
  canRerunChecks: data.canRerunChecks,
  unresolvedThreads: data.reviewThreads.unresolved,
  threadsTruncated: data.reviewThreads.truncated,
  closingIssues: data.closingIssues.map(issue => closingIssueOf(ref, issue)),
  closingIssuesTruncated: data.closingIssuesTruncated,
  updatedAt: data.updatedAt,
  closedAt: data.closedAt,
})

/** Map one GitHub-native brief result to DSH's brief shape. */
export const briefOf = (ref: ChangeRequestRef, data: GitHubBrief): ChangeRequestBrief => ({
  ref,
  url: data.url,
  title: data.title,
  state: stateOf(data.state),
  draft: data.isDraft,
  mergeability: mergeabilityValue(data.mergeable),
  reviewDecision: reviewDecisionValue(data.reviewDecision),
  checksRollup: data.checksSummary,
})
