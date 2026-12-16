import type { ChangeRequestRef, ForgeRepository } from './types.ts'

const SEGMENT = /^[A-Za-z0-9_.-]+$/u
const GIT_SUFFIX = '.git'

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
  const scheme = /^(https?|ssh|git):\/\//iu.exec(trimmed)
  let host: string
  let path: string
  if (scheme === null) {
    const colon = trimmed.indexOf(':')
    if (colon <= 0 || trimmed[colon + 1] === '/') {
      return undefined
    }
    const authority = trimmed.slice(0, colon)
    const at = authority.lastIndexOf('@')
    host = at >= 0 ? authority.slice(at + 1) : authority
    path = trimmed.slice(colon + 1)
  } else {
    const rest = trimmed.slice(scheme[0].length)
    const slash = rest.indexOf('/')
    if (slash <= 0) {
      return undefined
    }
    const authority = rest.slice(0, slash)
    const at = authority.lastIndexOf('@')
    host = at >= 0 ? authority.slice(at + 1) : authority
    if (scheme[1]?.toLowerCase() === 'http' || scheme[1]?.toLowerCase() === 'https') {
      if (host === '') {
        return undefined
      }
    } else {
      const colon = host.indexOf(':')
      if (colon >= 0) {
        host = host.slice(0, colon)
      }
    }
    path = rest.slice(slash + 1)
  }
  if (host === '' || host.includes('/') || host.includes('@') || /\s/u.test(host)) {
    return undefined
  }
  const portColon = host.indexOf(':')
  if (
    portColon >= 0 &&
    (host.indexOf(':', portColon + 1) >= 0 || !/^\d+$/u.test(host.slice(portColon + 1)))
  ) {
    return undefined
  }
  let trimmedPath = path
  while (trimmedPath.endsWith('/')) {
    trimmedPath = trimmedPath.slice(0, -1)
  }
  if (trimmedPath.toLowerCase().endsWith(GIT_SUFFIX)) {
    trimmedPath = trimmedPath.slice(0, -GIT_SUFFIX.length)
  }
  const parts = trimmedPath.split('/')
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
