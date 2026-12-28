/**
 * The DSH forge contract this provider implements, re-exported from the peer package so the
 * provider is checked against the exact vocabulary it serves.
 */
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
  ForgeCheckId,
  ForgeFailure,
  ForgeProvider,
  ForgeReadiness,
  ForgeRepository,
  Mergeability,
  MergeMethod,
  MergeRequest,
  ReviewDecision,
  ReviewVerdict,
} from '@deepseek-ai/dsh-experimental-forge'

import type { ForgeFailure } from '@deepseek-ai/dsh-experimental-forge'

/** Why a forge read could not produce a result. */
export type ForgeFailureCode = ForgeFailure['code']
