/**
 * GitHub login for a Web profile reachable from another machine.
 *
 * The GitHub OAuth app secret stays on the host: this plugin asks the host broker for an authorize
 * URL, sends the browser there, and hands the one-time code and state back to the broker, which
 * verifies the login against `webAuth.github.allowedUsers`. A verified login becomes a Peer
 * admitted through dsh's own authentication registry, so API calls and WebSocket upgrades use the
 * same session as page requests.
 *
 * The dsh packages are imported as types only; the package has no runtime dependencies.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import net from 'node:net'
import type { Duplex } from 'node:stream'

import type { Context } from '@deepseek-ai/cordis'
import type {
  AuthenticationProvider,
  ConnectionTrustRequest,
  PeerScope,
} from '@deepseek-ai/dsh-client-connection'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'

/** Stable plugin name. */
export const name = '@idsh/remote-access'

/** Services owning HTTP admission, Peer creation and the credential chain. */
export const inject = ['webServer', 'connection', 'connection:authentication', 'webApp']

/** Where the host broker listens unless the profile points elsewhere. */
const DEFAULT_SOCKET_PATH = '/run/idsh-host/host.sock'
/** How often the broker is asked whether GitHub login is still configured. */
const DEFAULT_REFRESH_MS = 60_000
/** How long one status, begin or callback call may take. */
const DEFAULT_TIMEOUT_MS = 15_000
/** The callback spends its time on GitHub round trips, so it gets a longer budget than status. */
const CALLBACK_TIMEOUT_MS = 45_000
/** Browser login lifetime in days. */
const DEFAULT_SESSION_DAYS = 14
/** Bounds so a typo cannot disable refresh or make the login permanent. */
const MIN_REFRESH_MS = 1000
const MIN_TIMEOUT_MS = 100
const MIN_SESSION_DAYS = 1
const MAX_SESSION_DAYS = 3650
const MAX_TIMER_MS = 2_147_483_647
/** Bound on one broker answer line. */
const MAX_RESPONSE_BYTES = 1024 * 1024
const NEWLINE_BYTE = 0x0a
/** Session and login-state cookie names; the `dsh-auth-` prefix belongs to the token plugin. */
const SESSION_COOKIE = 'dsh-github-session'
const STATE_COOKIE = 'dsh-github-state'
const NEXT_COOKIE = 'dsh-github-next'
/** How long a browser may spend at GitHub before the state cookie is useless. */
const STATE_COOKIE_MAX_AGE_S = 600
const SECONDS_PER_DAY = 86_400
/** Session ids are 32 random bytes in base64url. */
const SESSION_BYTES = 32
/** Bounds on the login redirect target and the OAuth state echoed through the cookie. */
const MAX_NEXT_LENGTH = 2048
const MAX_STATE_LENGTH = 512
const MAX_CODE_LENGTH = 4096
const CALLBACK_PATH = '/auth/github/callback'
const CALLBACK_PATH_SEGMENT = CALLBACK_PATH.slice(1)
const LOGIN_PATH = '/auth/login'
const LOGIN_BEGIN_PATH = '/auth/github/login'
const LOGOUT_PATH = '/auth/logout'
const NO_STORE = 'no-store'
const HTML_TYPE = 'text/html; charset=utf-8'
const LINKED_HTML_ACCEPT = 'text/html'
const HTTP_OK = 200
const HTTP_NO_CONTENT = 204
const HTTP_FOUND = 302
const HTTP_NOT_FOUND = 404
const HTTP_METHOD_NOT_ALLOWED = 405
const ASCII_SPACE = 0x20
const ASCII_DEL = 0x7f

export interface Config {
  /** Absolute path of the host broker's Unix socket. */
  readonly socketPath?: string
  /** How often the broker's `webAuth.status` is asked again, in milliseconds. */
  readonly refreshMs?: number
  /** How long one broker call may take, in milliseconds. */
  readonly timeoutMs?: number
  /** Browser login lifetime in days; restarting dsh logs every browser out. */
  readonly sessionDays?: number
}

interface ResolvedConfig {
  readonly socketPath: string
  readonly refreshMs: number
  readonly timeoutMs: number
  readonly sessionDays: number
}

interface HostAnswer {
  readonly text: string
  readonly data?: unknown
}

/** A refusal from the host broker, keeping its code so a retryable limit is distinguishable. */
class HostRefusal extends Error {
  readonly code: string | undefined

  constructor(message: string, code: string | undefined) {
    super(message)
    this.name = 'HostRefusal'
    this.code = code
  }
}

/** Only the advertised-URL getter is read from `webApp`, without depending on the Web bundle. */
interface WebApp {
  getAdvertisedUrl(): string
}

interface Session {
  readonly id: string
  readonly peer: PeerScope
  readonly expiresAt: number
  readonly upgrades: Set<Duplex>
}

interface HeadersLike {
  get(name: string): string | null
}

function isHeadersLike(value: unknown): value is HeadersLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { get?: unknown }).get === 'function'
  )
}

function headerValues(
  headers: ConnectionTrustRequest['headers'],
  headerName: string,
): readonly string[] {
  if (isHeadersLike(headers)) {
    const value = headers.get(headerName)
    return value === null ? [] : [value]
  }
  const record = headers as Readonly<Record<string, string | readonly string[] | undefined>>
  const value = record[headerName] ?? record[headerName.toLowerCase()]
  if (value === undefined) {
    return []
  }
  return typeof value === 'string' ? [value] : value
}

function cookieValue(
  headers: ConnectionTrustRequest['headers'],
  cookieName: string,
): string | undefined {
  for (const field of headerValues(headers, 'cookie')) {
    for (const part of field.split(';')) {
      const trimmed = part.trim()
      if (trimmed === '') {
        continue
      }
      const equals = trimmed.indexOf('=')
      if (equals === -1) {
        continue
      }
      if (trimmed.slice(0, equals) === cookieName) {
        const raw = trimmed.slice(equals + 1)
        try {
          return decodeURIComponent(raw)
        } catch {
          return raw
        }
      }
    }
  }
  return undefined
}

function hasAuthCookie(headers: ConnectionTrustRequest['headers']): boolean {
  for (const field of headerValues(headers, 'cookie')) {
    for (const part of field.split(';')) {
      const trimmed = part.trim()
      const equals = trimmed.indexOf('=')
      if (equals <= 0) {
        continue
      }
      if (trimmed.slice(0, equals).startsWith('dsh-auth-')) {
        return true
      }
    }
  }
  return false
}

function serializeCookie(
  cookieName: string,
  value: string,
  options: { path: string; maxAge: number; secure: boolean },
): string {
  const parts = [
    `${cookieName}=${value}`,
    `Path=${options.path}`,
    `Max-Age=${String(options.maxAge)}`,
    'HttpOnly',
    'SameSite=Lax',
  ]
  if (options.secure) {
    parts.push('Secure')
  }
  return parts.join('; ')
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

/** Only a local path may follow the login, so the page cannot be used as an open redirect. */
function safeNext(value: string | null | undefined): string | undefined {
  if (value == null || value === '' || value.length > MAX_NEXT_LENGTH) {
    return undefined
  }
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
    return undefined
  }
  // Control characters could split a Location header.
  for (const character of value) {
    const code = character.codePointAt(0)
    if (code !== undefined && (code < ASCII_SPACE || code === ASCII_DEL)) {
      return undefined
    }
  }
  let url: URL
  try {
    url = new URL(value, 'http://dsh.invalid')
  } catch {
    return undefined
  }
  if (url.origin !== 'http://dsh.invalid') {
    return undefined
  }
  const target = `${url.pathname}${url.search}${url.hash}`
  // Dot-segment removal can turn `/..//host` into `//host`, which a Location header would read
  // as another host.
  if (target.startsWith('//')) {
    return undefined
  }
  return target
}

function requestUrl(request: IncomingMessage): URL | undefined {
  try {
    return new URL(request.url ?? '/', 'http://dsh.invalid')
  } catch {
    return undefined
  }
}

function secureEqual(left: string, right: string): boolean {
  const a = Buffer.from(left)
  const b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function answerObject(answer: HostAnswer): Record<string, unknown> | undefined {
  const data = parseObject(answer.data)
  if (data !== undefined) {
    return data
  }
  try {
    return parseObject(JSON.parse(answer.text) as unknown)
  } catch {
    return undefined
  }
}

function authorizeUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'github.com' ||
    url.pathname !== '/login/oauth/authorize'
  ) {
    return undefined
  }
  return url.toString()
}

interface PublicBase {
  readonly base: string
  readonly prefix: string
  readonly secure: boolean
}

function advertisedBase(ctx: Context): PublicBase {
  const webApp = ctx.get('webApp') as WebApp
  const advertised = webApp.getAdvertisedUrl()
  const base = advertised.endsWith('/') ? advertised : `${advertised}/`
  const parsed = new URL(base)
  const prefix = parsed.pathname.replace(/\/+$/u, '')
  return { base, prefix, secure: parsed.protocol === 'https:' }
}

function publicPath(base: PublicBase, path: string): string {
  return path === '/' ? `${base.prefix}/` : `${base.prefix}${path}`
}

function resolveConfig(raw: Config): ResolvedConfig {
  const socketPath = raw.socketPath ?? DEFAULT_SOCKET_PATH
  if (typeof socketPath !== 'string' || !socketPath.startsWith('/')) {
    throw new Error('remote-access: socketPath must be an absolute path')
  }
  const refreshMs = raw.refreshMs ?? DEFAULT_REFRESH_MS
  if (
    typeof refreshMs !== 'number' ||
    !Number.isFinite(refreshMs) ||
    refreshMs < MIN_REFRESH_MS ||
    refreshMs > MAX_TIMER_MS
  ) {
    throw new Error(
      `remote-access: refreshMs must be between ${String(MIN_REFRESH_MS)} and ${String(MAX_TIMER_MS)}`,
    )
  }
  const timeoutMs = raw.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (
    typeof timeoutMs !== 'number' ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs < MIN_TIMEOUT_MS ||
    timeoutMs > MAX_TIMER_MS
  ) {
    throw new Error(
      `remote-access: timeoutMs must be between ${String(MIN_TIMEOUT_MS)} and ${String(MAX_TIMER_MS)}`,
    )
  }
  const sessionDays = raw.sessionDays ?? DEFAULT_SESSION_DAYS
  if (
    typeof sessionDays !== 'number' ||
    !Number.isInteger(sessionDays) ||
    sessionDays < MIN_SESSION_DAYS ||
    sessionDays > MAX_SESSION_DAYS
  ) {
    throw new Error(
      `remote-access: sessionDays must be an integer between ${String(MIN_SESSION_DAYS)} and ${String(MAX_SESSION_DAYS)}`,
    )
  }
  return { socketPath, refreshMs, timeoutMs, sessionDays }
}

/** Ask the host broker one operation over its Unix socket. */
function callHost(
  socketPath: string,
  op: string,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<HostAnswer> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath)
    let buffer = Buffer.alloc(0)
    let settled = false
    const finish = (error: Error | null, reply?: HostAnswer): void => {
      if (settled) {
        return
      }
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error === null && reply !== undefined) {
        resolve(reply)
      } else {
        reject(error ?? new Error('the host broker gave no answer'))
      }
    }
    const timer = setTimeout(() => {
      finish(new Error(`the host broker did not answer within ${String(timeoutMs)} ms`))
    }, timeoutMs)
    timer.unref?.()
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ op, args })}\n`)
    })
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length > MAX_RESPONSE_BYTES) {
        finish(new Error('the host broker answered past the line ceiling'))
        return
      }
      const newline = buffer.indexOf(NEWLINE_BYTE)
      if (newline === -1) {
        return
      }
      let value: unknown
      try {
        value = JSON.parse(buffer.subarray(0, newline).toString('utf8')) as unknown
      } catch {
        finish(new Error('the host broker answered with a line that is not JSON'))
        return
      }
      const envelope = parseObject(value)
      if (envelope === undefined) {
        finish(new Error('the host broker answered without an object'))
        return
      }
      if (envelope['ok'] === true) {
        const result = envelope['result']
        if (typeof result !== 'string') {
          finish(new Error('the host broker answered without a result'))
          return
        }
        finish(null, {
          text: result,
          ...(envelope['data'] === undefined ? {} : { data: envelope['data'] }),
        })
        return
      }
      const fault = parseObject(envelope['error'])
      const message = fault?.['message']
      const code = fault?.['code']
      finish(
        new HostRefusal(
          typeof message === 'string' && message !== ''
            ? message
            : 'the host broker refused the request',
          typeof code === 'string' && code !== '' ? code : undefined,
        ),
      )
    })
    socket.once('error', (error: NodeJS.ErrnoException) => {
      finish(
        new Error(
          `the host broker is not reachable at ${socketPath} (${error.code ?? error.message})`,
        ),
      )
    })
    socket.once('close', () => {
      finish(new Error('the host broker closed the connection without an answer'))
    })
  })
}

function loginResponseHeaders(): Record<string, string> {
  return {
    'content-type': HTML_TYPE,
    'cache-control': NO_STORE,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  }
}

function loginPage(next: string, error: string | undefined, action: string): string {
  const messages: Record<string, string> = {
    denied: '已取消 GitHub 登录。',
    busy: 'GitHub 登录请求过多，请稍后重试。',
    failed: 'GitHub 登录失败，请稍后重试。',
    'not-allowed': '该 GitHub 账号无权访问此实例。',
    state: '登录请求已过期，请重试。',
  }
  const message =
    error !== undefined && Object.hasOwn(messages, error) ? messages[error] : undefined
  const alert = message === undefined ? '' : `<p role="alert">${escapeHtml(message)}</p>`
  const hidden = next === '/' ? '' : `<input type="hidden" name="next" value="${escapeHtml(next)}">`
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>GitHub 登录</title></head>
<body>
<main>
<h1>GitHub 登录</h1>
${alert}
<form method="get" action="${escapeHtml(action)}">
${hidden}
<button type="submit">使用 GitHub 登录</button>
</form>
</main>
</body>
</html>
`
}

/**
 * The callback must not answer with a redirect: following it would keep GitHub's `Sec-Fetch-Site:
 * cross-site` on the first landing request, which dsh's admission rejects with 403. A document
 * served from this origin navigates same-origin, so the session cookie is used.
 */
function loginSuccessPage(target: string): string {
  const scriptTarget = JSON.stringify(target).replaceAll('<', '\\u003c')
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>GitHub 登录</title></head>
<body>
<p><a href="${escapeHtml(target)}">继续</a></p>
<script>location.replace(${scriptTarget})</script>
</body>
</html>
`
}

/** Register the GitHub login routes, session registry and host status polling. */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const resolved = resolveConfig(config)
  const warn = (message: string): void => {
    ctx.logger.warn(message)
  }
  const sessions = new Map<string, Session>()
  const byPeer = new Map<PeerScope, Session>()
  let active = false
  let disposed = false
  let activation = 0
  let refreshInFlight = false
  let lastStatusWarning = ''

  const endSession = async (session: Session, disposePeer: boolean): Promise<void> => {
    sessions.delete(session.id)
    byPeer.delete(session.peer)
    for (const socket of session.upgrades) {
      socket.destroy()
    }
    session.upgrades.clear()
    if (disposePeer) {
      try {
        await session.peer.dispose()
      } catch (error) {
        warn(`remote-access: closing a login Peer failed: ${errorMessage(error)}`)
      }
    }
  }

  /** Removes the session immediately; a slow or stalled Peer disposal cannot block callers. */
  const revokeLater = (session: Session): void => {
    void endSession(session, true).catch((error: unknown) => {
      warn(`remote-access: revoking a login session failed: ${errorMessage(error)}`)
    })
  }

  const revokeAll = async (): Promise<void> => {
    await Promise.all([...sessions.values()].map(session => endSession(session, true)))
  }

  const liveSession = (request: ConnectionTrustRequest): Session | undefined => {
    const id = cookieValue(request.headers, SESSION_COOKIE)
    if (id === undefined) {
      return undefined
    }
    const session = sessions.get(id)
    if (session === undefined) {
      return undefined
    }
    if (session.peer.signal.aborted || Date.now() >= session.expiresAt) {
      revokeLater(session)
      return undefined
    }
    return session
  }

  const createSession = (): string => {
    const id = randomBytes(SESSION_BYTES).toString('base64url')
    const peer = ctx.connection.createPeer({ principal: { kind: 'owner' } })
    const session: Session = {
      id,
      peer,
      expiresAt: Date.now() + resolved.sessionDays * SECONDS_PER_DAY * 1000,
      upgrades: new Set(),
    }
    sessions.set(id, session)
    byPeer.set(peer, session)
    peer.signal.addEventListener(
      'abort',
      () => {
        void endSession(session, false)
      },
      { once: true },
    )
    return id
  }

  const statusRequest = async (): Promise<boolean | undefined> => {
    try {
      const answer = await callHost(resolved.socketPath, 'webAuth.status', {}, resolved.timeoutMs)
      const data = answerObject(answer)
      const enabled = data?.['enabled']
      if (typeof enabled !== 'boolean') {
        throw new Error('the status answer has no enabled flag')
      }
      lastStatusWarning = ''
      return enabled
    } catch (error) {
      const message = errorMessage(error)
      if (message !== lastStatusWarning) {
        lastStatusWarning = message
        warn(`remote-access: GitHub login status unavailable: ${message}`)
      }
      return undefined
    }
  }

  const refresh = async (): Promise<void> => {
    if (refreshInFlight) {
      return
    }
    refreshInFlight = true
    try {
      const now = Date.now()
      for (const session of sessions.values()) {
        if (session.peer.signal.aborted || now >= session.expiresAt) {
          revokeLater(session)
        }
      }
      const enabled = await statusRequest()
      if (disposed || enabled === undefined) {
        return
      }
      if (enabled === active) {
        return
      }
      active = enabled
      activation += 1
      if (!enabled) {
        for (const session of sessions.values()) {
          revokeLater(session)
        }
      }
    } finally {
      refreshInFlight = false
    }
  }

  const redirect = (
    response: ServerResponse,
    location: string,
    cookies: readonly string[] = [],
  ): void => {
    const headers: Record<string, string | string[]> = {
      location,
      'cache-control': NO_STORE,
    }
    if (cookies.length > 0) {
      headers['set-cookie'] = [...cookies]
    }
    response.writeHead(HTTP_FOUND, headers)
    response.end()
  }

  const sendText = (response: ServerResponse, status: number, body: string): void => {
    response.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': NO_STORE,
      'x-content-type-options': 'nosniff',
    })
    response.end(`${body}\n`)
  }

  const cookieOptions = (
    base: PublicBase,
    path: string,
    maxAge: number,
  ): {
    path: string
    maxAge: number
    secure: boolean
  } => ({ path: publicPath(base, path), maxAge, secure: base.secure })

  const clearAuthCookies = (base: PublicBase): string[] => [
    serializeCookie(STATE_COOKIE, '', cookieOptions(base, '/auth', 0)),
    serializeCookie(NEXT_COOKIE, '', cookieOptions(base, '/auth', 0)),
  ]

  const loginError = (base: PublicBase, code: string, next: string): string =>
    `${publicPath(base, LOGIN_PATH)}?error=${encodeURIComponent(code)}&next=${encodeURIComponent(next)}`

  const handleLogin: WebRoute['handler'] = (request, response): void => {
    if (!active) {
      sendText(response, HTTP_NOT_FOUND, 'Not Found')
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(HTTP_METHOD_NOT_ALLOWED, { allow: 'GET, HEAD' })
      response.end()
      return
    }
    const url = requestUrl(request)
    const next = safeNext(url?.searchParams.get('next')) ?? '/'
    const error = url?.searchParams.get('error') ?? undefined
    response.writeHead(HTTP_OK, loginResponseHeaders())
    response.end(
      request.method === 'HEAD'
        ? undefined
        : loginPage(next, error, publicPath(advertisedBase(ctx), LOGIN_BEGIN_PATH)),
    )
  }

  const handleBegin: WebRoute['handler'] = async (request, response): Promise<void> => {
    if (!active) {
      sendText(response, HTTP_NOT_FOUND, 'Not Found')
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(HTTP_METHOD_NOT_ALLOWED, { allow: 'GET, HEAD' })
      response.end()
      return
    }
    const url = requestUrl(request)
    const next = safeNext(url?.searchParams.get('next')) ?? '/'
    const base = advertisedBase(ctx)
    const startedActivation = activation
    let target: string
    let state: string
    try {
      const redirectUri = new URL(CALLBACK_PATH_SEGMENT, base.base).toString()
      const answer = await callHost(
        resolved.socketPath,
        'webAuth.begin',
        { redirectUri },
        resolved.timeoutMs,
      )
      const data = answerObject(answer)
      const checkedUrl = authorizeUrl(data?.['url'])
      const checkedState = data?.['state']
      if (checkedUrl === undefined) {
        throw new Error('the begin answer has no usable authorize URL')
      }
      if (
        typeof checkedState !== 'string' ||
        checkedState === '' ||
        checkedState.length > MAX_STATE_LENGTH
      ) {
        throw new Error('the begin answer has no usable state')
      }
      target = checkedUrl
      state = checkedState
    } catch (error) {
      const busy = error instanceof HostRefusal && error.code === 'too-many-requests'
      warn(`remote-access: GitHub login could not start: ${errorMessage(error)}`)
      redirect(response, loginError(base, busy ? 'busy' : 'failed', next))
      return
    }
    if (!active || disposed || activation !== startedActivation) {
      redirect(response, loginError(base, 'failed', next))
      return
    }
    redirect(response, target, [
      serializeCookie(
        STATE_COOKIE,
        encodeURIComponent(state),
        cookieOptions(base, '/auth', STATE_COOKIE_MAX_AGE_S),
      ),
      serializeCookie(
        NEXT_COOKIE,
        encodeURIComponent(next),
        cookieOptions(base, '/auth', STATE_COOKIE_MAX_AGE_S),
      ),
    ])
  }

  const handleCallback: WebRoute['handler'] = async (request, response): Promise<void> => {
    if (!active) {
      sendText(response, HTTP_NOT_FOUND, 'Not Found')
      return
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(HTTP_METHOD_NOT_ALLOWED, { allow: 'GET, HEAD' })
      response.end()
      return
    }
    const url = requestUrl(request)
    const base = advertisedBase(ctx)
    const next = safeNext(cookieValue(request.headers, NEXT_COOKIE)) ?? '/'
    if (url === undefined) {
      redirect(response, loginError(base, 'failed', next), clearAuthCookies(base))
      return
    }
    if (url.searchParams.has('error')) {
      redirect(response, loginError(base, 'denied', next), clearAuthCookies(base))
      return
    }
    const codes = url.searchParams.getAll('code')
    const states = url.searchParams.getAll('state')
    const code = codes.length === 1 ? codes[0] : undefined
    const state = states.length === 1 ? states[0] : undefined
    const cookieState = cookieValue(request.headers, STATE_COOKIE)
    if (
      code == null ||
      code === '' ||
      code.length > MAX_CODE_LENGTH ||
      state == null ||
      state === '' ||
      state.length > MAX_STATE_LENGTH ||
      cookieState === undefined ||
      !secureEqual(state, cookieState)
    ) {
      redirect(response, loginError(base, 'state', next), clearAuthCookies(base))
      return
    }
    let allowed: boolean
    const startedActivation = activation
    try {
      const answer = await callHost(
        resolved.socketPath,
        'webAuth.callback',
        { code, state },
        Math.max(resolved.timeoutMs, CALLBACK_TIMEOUT_MS),
      )
      const data = answerObject(answer)
      const checkedLogin = data?.['login']
      const checkedAllowed = data?.['allowed']
      if (
        typeof checkedLogin !== 'string' ||
        checkedLogin === '' ||
        typeof checkedAllowed !== 'boolean'
      ) {
        throw new Error('the callback answer has no login verdict')
      }
      allowed = checkedAllowed
    } catch (error) {
      const busy = error instanceof HostRefusal && error.code === 'too-many-requests'
      warn(`remote-access: GitHub login verification failed: ${errorMessage(error)}`)
      redirect(
        response,
        loginError(base, busy ? 'busy' : 'failed', next),
        busy ? [] : clearAuthCookies(base),
      )
      return
    }
    if (!allowed) {
      redirect(response, loginError(base, 'not-allowed', next), clearAuthCookies(base))
      return
    }
    if (!active || disposed || activation !== startedActivation) {
      redirect(response, loginError(base, 'failed', next), clearAuthCookies(base))
      return
    }
    let sessionId: string
    try {
      sessionId = createSession()
    } catch (error) {
      warn(`remote-access: creating a login Peer failed: ${errorMessage(error)}`)
      redirect(response, loginError(base, 'failed', next), clearAuthCookies(base))
      return
    }
    response.writeHead(HTTP_OK, {
      ...loginResponseHeaders(),
      'set-cookie': [
        ...clearAuthCookies(base),
        serializeCookie(
          SESSION_COOKIE,
          sessionId,
          cookieOptions(base, '/', resolved.sessionDays * SECONDS_PER_DAY),
        ),
      ],
    })
    response.end(request.method === 'HEAD' ? undefined : loginSuccessPage(publicPath(base, next)))
  }

  const handleLogout: WebRoute['handler'] = (request, response): void => {
    if (request.method !== 'POST') {
      response.writeHead(HTTP_METHOD_NOT_ALLOWED, { allow: 'POST' })
      response.end()
      return
    }
    const id = cookieValue(request.headers, SESSION_COOKIE)
    if (id !== undefined) {
      const session = sessions.get(id)
      if (session !== undefined) {
        revokeLater(session)
      }
    }
    const base = advertisedBase(ctx)
    response.writeHead(HTTP_NO_CONTENT, {
      'cache-control': NO_STORE,
      'set-cookie': [serializeCookie(SESSION_COOKIE, '', cookieOptions(base, '/', 0))],
    })
    response.end()
  }

  // Unauthenticated page navigation is sent to the login page instead of an empty 401. API,
  // WebSocket and asset requests are left to dsh's own admission, and the token plugin's own
  // cookie or `/?token=` exchange is never intercepted, so emergency token access still works.
  const shouldRedirectToLogin = (request: IncomingMessage, url: URL | undefined): boolean => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return false
    }
    const accept = headerValues(request.headers, 'accept').join(',')
    if (!accept.includes(LINKED_HTML_ACCEPT)) {
      return false
    }
    if (url === undefined) {
      return false
    }
    if (url.pathname.startsWith('/auth/') || url.pathname.startsWith('/api/')) {
      return false
    }
    if (url.pathname === '/' && url.searchParams.has('token')) {
      return false
    }
    return !hasAuthCookie(request.headers)
  }

  const requestListener = async (
    request: IncomingMessage,
    response: ServerResponse,
    next: () => Promise<void>,
  ): Promise<void> => {
    const url = requestUrl(request)
    // GitHub returns to the callback as a cross-site top-level navigation, which dsh's
    // Sec-Fetch-Site admission fence rejects with 403 before an anonymous WebRoute runs.
    // Handle the callback here, before dsh's admission, like dsh's own OAuth callbacks.
    if (url?.pathname === CALLBACK_PATH) {
      await handleCallback(request, response)
      return
    }
    if (!active || !shouldRedirectToLogin(request, url)) {
      await next()
      return
    }
    if (liveSession(request) !== undefined) {
      await next()
      return
    }
    const base = advertisedBase(ctx)
    const target = safeNext(url === undefined ? undefined : `${url.pathname}${url.search}`) ?? '/'
    redirect(response, `${publicPath(base, LOGIN_PATH)}?next=${encodeURIComponent(target)}`)
  }

  const upgradeListener = async (
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    peer: PeerScope | undefined,
    next: () => Promise<void>,
  ): Promise<void> => {
    void request
    void head
    if (peer !== undefined) {
      const session = byPeer.get(peer)
      if (session !== undefined) {
        session.upgrades.add(socket)
        socket.once('close', () => {
          session.upgrades.delete(socket)
        })
      }
    }
    await next()
  }

  ctx.effect(() => {
    const disposers: (() => void | Promise<void>)[] = []
    const disposeRoutes = (): void => {
      for (const dispose of disposers.splice(0)) {
        try {
          const result = dispose()
          if (result instanceof Promise) {
            void result.catch((error: unknown) => {
              warn(`remote-access: teardown failed: ${errorMessage(error)}`)
            })
          }
        } catch (error) {
          warn(`remote-access: teardown failed: ${errorMessage(error)}`)
        }
      }
    }
    try {
      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: LOGIN_PATH,
          auth: 'anonymous',
          handler: handleLogin,
        }),
      )
      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: LOGIN_BEGIN_PATH,
          auth: 'anonymous',
          handler: handleBegin,
        }),
      )
      disposers.push(
        ctx.webServer.register({
          kind: 'exact',
          path: LOGOUT_PATH,
          auth: 'anonymous',
          handler: handleLogout,
        }),
      )
      const provider: AuthenticationProvider = {
        authenticate(request) {
          if (!active) {
            return undefined
          }
          return liveSession(request)?.peer
        },
      }
      disposers.push(ctx.connection.authentication.register(provider))
    } catch (error) {
      disposeRoutes()
      throw error
    }
    ctx.on('webserver/request', requestListener)
    ctx.on('webserver/upgrade', upgradeListener)
    const timer = setInterval(() => {
      void refresh()
    }, resolved.refreshMs)
    timer.unref?.()
    return async () => {
      disposed = true
      clearInterval(timer)
      disposeRoutes()
      await revokeAll()
    }
  }, 'remote-access: GitHub login')

  await refresh()
}
