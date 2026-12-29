/**
 * GitHub OAuth login on the host side.
 *
 * The container never holds the OAuth app secret or talks to GitHub for a login: it asks the host
 * broker for an authorize URL and hands back the one-time code and state. The secret stays in the
 * host configuration (or a file it names), the code exchange and the `/user` lookup go through the
 * host's own network, and only the verified GitHub login is returned — never the access token.
 */
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'

import {
  GITHUB_CALLBACK_PATH,
  GITHUB_LOOPBACK_HOSTNAMES,
  MAX_GITHUB_REDIRECT_URI_CHARS,
} from './constants.ts'
import { BrokerFault } from './protocol.ts'

/** GitHub's OAuth endpoints. No scope is requested: the public identity is all a login needs. */
const AUTHORIZE_URL = 'https://github.com/login/oauth/authorize'
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token'
const USER_URL = 'https://api.github.com/user'

/** How long a one-time login state may be redeemed. */
const STATE_TTL_MS = 10 * 60 * 1000
/** Bound on outstanding states, so a caller cannot grow the map without bound. */
const MAX_PENDING_STATES = 256
/** Bound on the exchange and user lookup, below the callback op's own timeout. */
const GITHUB_TIMEOUT_MS = 15_000
/** The state is 32 random bytes in base64url: 43 characters. */
const STATE_BYTES = 32
/** Bound on GitHub's response bodies: a token/user answer is tiny. */
const MAX_GITHUB_BODY_CHARS = 65_536

export interface WebAuthGithubConfig {
  readonly clientId: string
  readonly clientSecret?: string
  readonly clientSecretPath?: string
  readonly allowedUsers: readonly string[]
}

export interface WebAuthConfig {
  readonly github: WebAuthGithubConfig
}

export interface WebAuthBegin {
  url: string
  state: string
}

export interface WebAuthIdentity {
  login: string
  allowed: boolean
}

export interface WebAuthRuntimeOptions {
  now?: () => number
}

interface PendingState {
  at: number
  redirectUri: string
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function jsonObject(body: string, what: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw new BrokerFault('unavailable', `${what} returned invalid JSON`)
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BrokerFault('unavailable', `${what} returned an unexpected payload`)
  }
  return parsed as Record<string, unknown>
}

function checkedRedirectUri(value: string): string {
  if (value.length > MAX_GITHUB_REDIRECT_URI_CHARS) {
    throw new BrokerFault(
      'bad-argument',
      `redirectUri must be at most ${String(MAX_GITHUB_REDIRECT_URI_CHARS)} characters`,
    )
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new BrokerFault('bad-argument', 'redirectUri must be a URL')
  }
  const loopback = GITHUB_LOOPBACK_HOSTNAMES.has(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new BrokerFault(
      'bad-argument',
      'redirectUri must use https (http is allowed only on loopback)',
    )
  }
  if (url.username !== '' || url.password !== '') {
    throw new BrokerFault('bad-argument', 'redirectUri must not carry credentials')
  }
  if (url.search !== '' || url.hash !== '') {
    throw new BrokerFault('bad-argument', 'redirectUri must not carry a query or fragment')
  }
  if (!url.pathname.endsWith(GITHUB_CALLBACK_PATH)) {
    throw new BrokerFault('bad-argument', `redirectUri must end with ${GITHUB_CALLBACK_PATH}`)
  }
  return url.toString()
}

/** A live GitHub login: issues one-time states and verifies a callback's code. */
export class WebAuthRuntime {
  private readonly github: WebAuthGithubConfig
  private readonly now: () => number
  private readonly pending = new Map<string, PendingState>()

  constructor(config: WebAuthConfig, options: WebAuthRuntimeOptions = {}) {
    this.github = config.github
    this.now = options.now ?? Date.now
  }

  /** Drop expired states, then refuse if too many fresh ones are still open. */
  private prune(): void {
    const at = this.now()
    for (const [state, entry] of this.pending) {
      if (at - entry.at > STATE_TTL_MS) {
        this.pending.delete(state)
      }
    }
    if (this.pending.size >= MAX_PENDING_STATES) {
      throw new BrokerFault('too-many-requests', 'too many pending GitHub logins; try again later')
    }
  }

  /** A fresh authorize URL and the one-time state the callback must echo. */
  begin(redirectUri: string): WebAuthBegin {
    const checked = checkedRedirectUri(redirectUri)
    this.prune()
    const state = randomBytes(STATE_BYTES).toString('base64url')
    this.pending.set(state, { at: this.now(), redirectUri: checked })
    const url = new URL(AUTHORIZE_URL)
    url.searchParams.set('client_id', this.github.clientId)
    url.searchParams.set('redirect_uri', checked)
    url.searchParams.set('state', state)
    return { url: url.toString(), state }
  }

  /** Refuse an unknown or expired state without spending the one-time state. */
  checkState(state: string): void {
    const entry = this.pending.get(state)
    if (entry === undefined) {
      throw new BrokerFault('bad-argument', 'the GitHub login state is unknown; start again')
    }
    if (this.now() - entry.at > STATE_TTL_MS) {
      throw new BrokerFault('bad-argument', 'the GitHub login state expired; start again')
    }
  }

  private async clientSecret(): Promise<string> {
    const secret = this.github.clientSecret
    if (secret !== undefined) {
      return secret
    }
    const path = this.github.clientSecretPath
    if (path === undefined) {
      throw new BrokerFault('unavailable', 'webAuth.github has no client secret configured')
    }
    let contents: string
    try {
      contents = await readFile(path, 'utf8')
    } catch (error) {
      throw new BrokerFault('unavailable', `webAuth secret could not be read: ${messageOf(error)}`)
    }
    const trimmed = contents.trim()
    if (trimmed === '') {
      throw new BrokerFault('unavailable', `webAuth secret file ${path} is empty`)
    }
    return trimmed
  }

  private async readBody(response: Response, what: string): Promise<string> {
    const body = await response.text()
    if (body.length > MAX_GITHUB_BODY_CHARS) {
      throw new BrokerFault('unavailable', `${what} returned an oversized body`)
    }
    return body
  }

  private async readJson(response: Response, what: string): Promise<Record<string, unknown>> {
    const body = await this.readBody(response, what)
    if (!response.ok) {
      throw new BrokerFault('unavailable', `${what} returned HTTP ${String(response.status)}`)
    }
    return jsonObject(body, what)
  }

  private timeoutSignal(signal: AbortSignal | undefined): AbortSignal {
    const timeout = AbortSignal.timeout(GITHUB_TIMEOUT_MS)
    return signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  }

  /** Verify one callback: burn the state, exchange the code, look up the GitHub login. */
  async complete(code: string, state: string, signal?: AbortSignal): Promise<WebAuthIdentity> {
    const entry = this.pending.get(state)
    // Single use even when the exchange fails: a code cannot be replayed and a state cannot be
    // tried twice.
    this.pending.delete(state)
    if (entry === undefined) {
      throw new BrokerFault('bad-argument', 'the GitHub login state is unknown; start again')
    }
    if (this.now() - entry.at > STATE_TTL_MS) {
      throw new BrokerFault('bad-argument', 'the GitHub login state expired; start again')
    }
    if (code === '') {
      throw new BrokerFault('bad-argument', 'the GitHub login code is missing')
    }
    const secret = await this.clientSecret()
    const combined = this.timeoutSignal(signal)
    let tokenResponse: Response
    try {
      tokenResponse = await fetch(ACCESS_TOKEN_URL, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({
          client_id: this.github.clientId,
          client_secret: secret,
          code,
          redirect_uri: entry.redirectUri,
        }),
        signal: combined,
      })
    } catch (error) {
      throw new BrokerFault(
        'unavailable',
        `GitHub login could not be verified: ${messageOf(error)}`,
      )
    }
    const tokenData = await this.readJson(tokenResponse, 'GitHub token exchange')
    const tokenError = tokenData['error']
    if (typeof tokenError === 'string') {
      const description = tokenData['error_description']
      throw new BrokerFault(
        'bad-request',
        `GitHub rejected the login: ${typeof description === 'string' ? description : tokenError}`,
      )
    }
    const token = tokenData['access_token']
    if (typeof token !== 'string' || token === '') {
      throw new BrokerFault('unavailable', 'GitHub token exchange returned no access token')
    }
    let userResponse: Response
    try {
      userResponse = await fetch(USER_URL, {
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${token}`,
          'user-agent': 'idsh-host-broker',
          'x-github-api-version': '2022-11-28',
        },
        signal: combined,
      })
    } catch (error) {
      throw new BrokerFault('unavailable', `GitHub user lookup failed: ${messageOf(error)}`)
    }
    const user = await this.readJson(userResponse, 'GitHub user lookup')
    const login = user['login']
    if (typeof login !== 'string' || login === '') {
      throw new BrokerFault('unavailable', 'GitHub user lookup returned no login')
    }
    const normalized = login.toLowerCase()
    const allowed = this.github.allowedUsers.some(account => account.toLowerCase() === normalized)
    return { login, allowed }
  }
}

export function createWebAuthRuntime(
  config: WebAuthConfig,
  options: WebAuthRuntimeOptions = {},
): WebAuthRuntime {
  return new WebAuthRuntime(config, options)
}
