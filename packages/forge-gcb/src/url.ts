import type { ChangeRequestRef, ForgeRepository } from './types.ts'

const SEGMENT = /^[A-Za-z0-9_.-]+$/u

/** Whether a GitHub owner or repository name can be inlined into a gcb request. */
export const isSegment = (value: string): boolean => SEGMENT.test(value)

/** A parsed GitHub repository location. */
export interface ParsedRemote {
  readonly host: string
  readonly owner: string
  readonly name: string
}

/** A parsed GitHub pull request web URL. */
export interface ParsedPullRequest {
  readonly host: string
  readonly owner: string
  readonly name: string
  readonly number: number
}

/**
 * Parse the Git remote forms Git reports: `http(s)://[user@]host[:port]/owner/name`,
 * `ssh://[user@]host[:port]/owner/name`, `git://host/owner/name` and the scp-like
 * `[user@]host:owner/name`, with an optional `.git` suffix or trailing slash. HTTP(S) ports belong
 * to the host identity; SSH and Git transport ports do not.
 */
export const parseRemoteUrl = (url: string): ParsedRemote | undefined => {
  const trimmed = url.trim()
  const scheme =
    /^https?:\/\/(?:[^@/]+@)?([^/:]+(?::\d+)?)\/(.+)$/iu.exec(trimmed) ??
    /^(?:ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/iu.exec(trimmed)
  const scp = scheme === null ? /^(?:[^@/:]+@)?([^/:]+):(?!\/\/)(.+)$/u.exec(trimmed) : null
  const match = scheme ?? scp
  if (match === null) {
    return undefined
  }
  const [, host = '', path = ''] = match
  const parts = path
    .replace(/\/+$/u, '')
    .replace(/\.git$/iu, '')
    .split('/')
  if (parts.length !== 2) {
    return undefined
  }
  const [owner = '', name = ''] = parts
  if (!isSegment(owner) || !isSegment(name)) {
    return undefined
  }
  return { host: host.toLowerCase(), owner, name }
}

/** Parse a pull request web URL such as `https://github.com/owner/name/pull/12/files`. */
export const parsePullRequestUrl = (url: string): ParsedPullRequest | undefined => {
  const match = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:[/?#].*)?$/iu.exec(url.trim())
  if (match === null) {
    return undefined
  }
  const [, host = '', owner = '', name = '', digits = ''] = match
  const number = Number(digits)
  if (!isSegment(owner) || !isSegment(name) || !Number.isSafeInteger(number) || number <= 0) {
    return undefined
  }
  return { host: host.toLowerCase(), owner, name, number }
}

/** Encode a repository-relative path for a GitHub web URL. */
export const encodedPath = (path: string): string =>
  path
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/')

/** Build the canonical web URL of a pull request. */
export const changeRequestUrl = (ref: ChangeRequestRef): string => {
  const { host, owner, name } = ref.repository
  return `https://${host}/${owner}/${name}/pull/${ref.number}`
}

/** Build the web page of one file at a commit. */
export const fileUrl = (ref: ChangeRequestRef, commit: string, path: string): string => {
  const { host, owner, name } = ref.repository
  return `https://${host}/${owner}/${name}/blob/${commit}/${encodedPath(path)}`
}

/** The served lowercase host of a repository, for matching a configured host set. */
export const repositoryHost = (repository: ForgeRepository): string => repository.host.toLowerCase()
