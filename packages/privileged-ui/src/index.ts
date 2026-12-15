import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { isIP } from 'node:net'

/**
 * Host half. The decision this package carries is made in the browser (see ./client), because that
 * is where dsh decides whether the privileged surface belongs to the page. The browser cannot
 * answer it alone: what counts as this deployment's own authority is the host's business, and dsh
 * already answers it — `connection.isTrustedRequest` on 0.3+, `connection.requestRejection` before,
 * is the fence its own API runs, browser login included. This half asks it and hands the verdict
 * over, so the browser never re-implements authority matching (and never gets it subtly wrong).
 */
export const name = '@idsh/privileged-ui'

/** The path the browser half reads. Read-only, and no secret: it is one boolean about the caller. */
export const trustedPath = '/idsh/trusted'

/**
 * Where the browser half posts the callback address it copied from the loopback page that could not
 * load.
 */
export const accountCallbackPath = '/idsh/account/callback'

const HTTP_OK = 200
const HTTP_FOUND = 302
const HTTP_BAD_REQUEST = 400
const HTTP_FORBIDDEN = 403
const HTTP_METHOD_NOT_ALLOWED = 405
const HTTP_NOT_FOUND = 404
const HTTP_CONFLICT = 409
const HTTP_GONE = 410
const HTTP_BAD_GATEWAY = 502
const MAX_CALLBACK_BODY = 8192
const CALLBACK_TIMEOUT_MS = 15_000
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

interface RouteRequest {
  method?: string
  headers?: Record<string, string | string[] | undefined>
  socket?: { localAddress?: string; localPort?: number; encrypted?: boolean }
}

interface CallbackRequest extends RouteRequest {
  [Symbol.asyncIterator]?(): AsyncIterator<unknown>
}

interface RouteResponse {
  writeHead(status: number, headers?: Record<string, string>): void
  end(body?: string): void
}

interface HostContext {
  webServer?: { register(route: unknown): (() => void) | void }
  get(name: string): unknown
  inject(names: string[], callback: (ctx: HostContext) => void): void
  effect(body: () => (() => void) | void): void
}

/** One parsed callback address: exactly the loopback /oauth/callback dsh's own listener answers. */
function callbackOf(value: unknown): URL | undefined {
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
    url.protocol !== 'http:' ||
    !LOOPBACK_HOSTNAMES.has(url.hostname) ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/oauth/callback' ||
    url.searchParams.getAll('code').length !== 1 ||
    url.searchParams.getAll('state').length !== 1 ||
    !url.searchParams.get('code') ||
    !url.searchParams.get('state')
  ) {
    return undefined
  }
  return url
}

/** Read and parse the one field the paste box sends, bounded so a body cannot hold the route open. */
async function bodyOf(request: CallbackRequest): Promise<unknown> {
  if (request[Symbol.asyncIterator] === undefined) {
    return undefined
  }
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  try {
    for await (const value of request as AsyncIterable<unknown>) {
      const chunk =
        typeof value === 'string'
          ? value
          : value instanceof Uint8Array
            ? decoder.decode(value, { stream: true })
            : ''
      size += chunk.length
      if (size > MAX_CALLBACK_BODY) {
        return undefined
      }
      text += chunk
    }
  } catch {
    return undefined
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** The TLS verification name an incoming request names, or nothing when its Host is an IP. */
function serverNameOf(headers: RouteRequest['headers']): string | undefined {
  const raw = headers?.host
  const authority = Array.isArray(raw) ? raw[0] : raw
  if (authority === undefined) {
    return undefined
  }
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/u.exec(authority)
  const hostname = bracketed?.[1] ?? authority.replace(/:\d+$/u, '')
  // An IP has no name to verify a certificate against; the host option stays the verification name.
  return hostname === '' || isIP(hostname) !== 0 ? undefined : hostname
}

/**
 * Replay the copied callback into dsh's own web server, under the Host the sign-in attempt expects.
 * Its account callback listener — `webserver/request` before route admission on 0.3, an exact route
 * on earlier lines — answers it, so this is the same request the browser would have made had the
 * loopback address been reachable from it.
 */
function replayCallback(request: RouteRequest, callback: URL): Promise<number> {
  const socket = request.socket
  const host = socket?.localAddress
  const port = socket?.localPort
  if (host === undefined || port === undefined) {
    return Promise.reject(new Error('the request carries no local listener address'))
  }
  // Replay over the transport the listener speaks: HTTPS requires TLS, and the certificate is
  // still verified — against the host name the incoming request named, not the bind address.
  const encrypted = socket?.encrypted === true
  const transport = encrypted ? httpsRequest : httpRequest
  return new Promise<number>((resolve, reject) => {
    const upstream = transport(
      {
        host,
        port,
        method: 'GET',
        path: `${callback.pathname}${callback.search}`,
        headers: { host: callback.host },
        timeout: CALLBACK_TIMEOUT_MS,
        // An IP Host has no TLS name: the empty string stops Node from taking the verification
        // name from the replay's Host header (the loopback callback), leaving the bind address as
        // the name the certificate is checked against.
        ...(encrypted ? { servername: serverNameOf(request.headers) ?? '' } : {}),
      },
      response => {
        const status = response.statusCode ?? 0
        response.resume()
        resolve(status)
      },
    )
    upstream.on('timeout', () => {
      upstream.destroy(new Error('callback replay timed out'))
    })
    upstream.on('error', reject)
    upstream.end()
  })
}

function answer(response: RouteResponse, status: number, body: Record<string, unknown>): void {
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  })
  response.end(JSON.stringify(body))
}

/** Answer the paste box by replaying the callback it carries into dsh's sign-in listener. */
async function answerAccountCallback(
  ctx: HostContext,
  request: CallbackRequest,
  response: RouteResponse,
): Promise<void> {
  if (request.method !== 'POST') {
    response.writeHead(HTTP_METHOD_NOT_ALLOWED, { allow: 'POST' })
    response.end()
    return
  }
  const rejection = rejectionFor(ctx, request)
  if (rejection !== undefined) {
    response.writeHead(rejection, { 'cache-control': 'no-store' })
    response.end()
    return
  }
  const body = await bodyOf(request)
  const callback = callbackOf(isObject(body) ? body.url : undefined)
  if (callback === undefined) {
    answer(response, HTTP_BAD_REQUEST, { ok: false, reason: 'invalid-callback' })
    return
  }
  let status: number
  try {
    status = await replayCallback(request, callback)
  } catch {
    answer(response, HTTP_BAD_GATEWAY, { ok: false, reason: 'replay-failed' })
    return
  }
  if (status === HTTP_FOUND) {
    answer(response, HTTP_OK, { ok: true })
  } else if (status === HTTP_BAD_REQUEST) {
    answer(response, HTTP_BAD_REQUEST, { ok: false, reason: 'invalid-callback' })
  } else if (status === HTTP_GONE || status === HTTP_NOT_FOUND) {
    answer(response, HTTP_CONFLICT, { ok: false, reason: 'not-waiting' })
  } else {
    answer(response, HTTP_BAD_GATEWAY, { ok: false, reason: 'replay-failed' })
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/**
 * What dsh's own API would do with this request: a status code to reject it, or nothing. The
 * connection service answers the same source fence its `/api` runs — 0.3.0-rc.1 exposes
 * `isTrustedRequest`, older lines exposed `requestRejection` (a status or nothing). A host with
 * neither is a reason to deny rather than to widen: the profile this package is installed into is
 * the one that serves the page.
 */
function rejectionFor(ctx: HostContext, request: RouteRequest): number | undefined {
  const connection = ctx.get('connection')
  if (!isObject(connection)) {
    return HTTP_FORBIDDEN
  }
  const trusted = connection.isTrustedRequest
  if (typeof trusted === 'function') {
    try {
      return (trusted as (this: unknown, request: unknown) => unknown).call(connection, request) ===
        true
        ? undefined
        : HTTP_FORBIDDEN
    } catch {
      return HTTP_FORBIDDEN
    }
  }
  const gate = connection.requestRejection
  if (typeof gate !== 'function') {
    return HTTP_FORBIDDEN
  }
  const verdict: unknown = (gate as (this: unknown, request: unknown) => unknown).call(
    connection,
    request,
  )
  if (verdict === undefined) {
    return undefined
  }
  // A gate that answers something other than a status is not a gate that says "allow".
  return typeof verdict === 'number' ? verdict : HTTP_FORBIDDEN
}

export function apply(ctx: HostContext): void {
  ctx.inject(['webServer'], scope => {
    const { webServer } = scope
    if (webServer !== undefined) {
      scope.effect(() =>
        webServer.register({
          kind: 'exact',
          path: trustedPath,
          handler: (request: RouteRequest, response: RouteResponse) => {
            if (request.method !== 'GET' && request.method !== 'HEAD') {
              response.writeHead(HTTP_METHOD_NOT_ALLOWED, { allow: 'GET' })
              response.end()
              return
            }
            const rejection = rejectionFor(ctx, request)
            response.writeHead(HTTP_OK, {
              'cache-control': 'no-store',
              'content-type': 'application/json; charset=utf-8',
            })
            response.end(
              JSON.stringify(
                rejection === undefined
                  ? { trusted: true }
                  : { trusted: false, reason: `request-rejected:${rejection}` },
              ),
            )
          },
        }),
      )
      scope.effect(() =>
        webServer.register({
          kind: 'exact',
          path: accountCallbackPath,
          handler: (request: CallbackRequest, response: RouteResponse) =>
            answerAccountCallback(ctx, request, response),
        }),
      )
    }
  })
}
