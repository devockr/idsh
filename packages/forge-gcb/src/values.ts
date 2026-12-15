import type { ForgeFailure, ForgeFailureCode } from './types.ts'

/** Whether a parsed JSON value is a plain object. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A JSON array narrowed without leaking `any` through `Array.isArray`. */
export const arrayOf = (value: unknown): readonly unknown[] | undefined =>
  Array.isArray(value) ? (value as readonly unknown[]) : undefined

const FAILURE_CODES = new Set<ForgeFailureCode>([
  'not-found',
  'unauthenticated',
  'too-large',
  'stale',
  'rate-limited',
  'unsupported',
  'tool-missing',
  'unavailable',
])

/** Whether a string is one of the DSH forge failure codes. */
export const isFailureCode = (value: unknown): value is ForgeFailureCode =>
  typeof value === 'string' && FAILURE_CODES.has(value as ForgeFailureCode)

/** Normalize an untrusted failure value, or undefined when it is not a failure object. */
export const asFailure = (value: unknown): ForgeFailure | undefined => {
  if (!isRecord(value) || !isFailureCode(value.code) || typeof value.message !== 'string') {
    return undefined
  }
  return { code: value.code, message: value.message }
}

/** The abort reason as an untyped value; Node's `AbortSignal.reason` is declared `any`. */
export const abortReason = (signal: AbortSignal): unknown =>
  (signal as { readonly reason?: unknown }).reason
