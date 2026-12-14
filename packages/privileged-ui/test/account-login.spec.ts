import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { getCACertificates, setDefaultCACertificates } from 'node:tls'

import { accountCallbackPath, apply, trustedPath } from '../src/index.ts'

const OK = 200
const FOUND = 302
const BAD_REQUEST = 400
const FORBIDDEN = 403
const METHOD_NOT_ALLOWED = 405
const CONFLICT = 409
const GONE = 410

interface RegisteredRoute {
  kind: string
  path: string
  handler: (request: unknown, response: unknown) => unknown
}

interface ResponseCapture {
  status: number | undefined
  body: string | undefined
  writeHead(status: number, headers?: Record<string, string>): void
  end(body?: string): void
}

function responseCapture(): ResponseCapture {
  return {
    status: undefined,
    body: undefined,
    writeHead(status: number) {
      this.status = status
    },
    end(body?: string) {
      this.body = body
    },
  }
}

interface Host {
  routes: Map<string, RegisteredRoute>
  cleanups: Array<() => void>
  ctx: Parameters<typeof apply>[0]
}

function hostWith(connection: Record<string, unknown>): Host {
  const routes = new Map<string, RegisteredRoute>()
  const cleanups: Array<() => void> = []
  const get = (name: string) => (name === 'connection' ? connection : undefined)
  const effect = (body: () => (() => void) | void) => {
    const off = body()
    if (typeof off === 'function') {
      cleanups.push(off)
    }
  }
  const webServer = {
    register(route: RegisteredRoute) {
      routes.set(route.path, route)
      const off = () => {
        routes.delete(route.path)
      }
      cleanups.push(off)
      return off
    },
  }
  const scope = { get, effect, webServer }
  const ctx = {
    get,
    effect,
    inject(names: string[], callback: (scope: unknown) => void) {
      if (names.includes('webServer')) {
        callback(scope)
      }
    },
  } as unknown as Parameters<typeof apply>[0]
  return { routes, cleanups, ctx }
}

interface DshServer {
  server: Server
  requests: Array<{ host?: string; url?: string }>
  respondWith(status: number): void
}

async function dshServer(): Promise<DshServer> {
  const requests: Array<{ host?: string; url?: string }> = []
  let status = FOUND
  const server = createServer((request, response) => {
    requests.push({ host: request.headers.host, url: request.url })
    response.writeHead(status)
    response.end()
  })
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve)
  })
  return {
    server,
    requests,
    respondWith(next: number) {
      status = next
    },
  }
}

function requestWith(
  server: { address(): AddressInfo | string | null },
  payload: string,
  method = 'POST',
  options: { encrypted?: boolean; host?: string } = {},
): unknown {
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  const readable = Readable.from([Buffer.from(payload)])
  return Object.assign(readable, {
    socket: {
      localAddress: address.address,
      localPort: address.port,
      ...(options.encrypted === true ? { encrypted: true } : {}),
    },
    method,
    headers: { host: options.host ?? 'nas.example', 'content-type': 'application/json' },
  })
}

function callbackUrl(body: string): string {
  return JSON.stringify({ url: `http://localhost:15081/oauth/callback?${body}` })
}

void test('the host serves the shell marker and the account callback', () => {
  const host = hostWith({ isTrustedRequest: () => true })
  apply(host.ctx)
  assert.ok(host.routes.has(trustedPath))
  assert.ok(host.routes.has(accountCallbackPath))
  for (const off of host.cleanups.toReversed()) {
    off()
  }
  assert.equal(host.routes.size, 0)
})

void test('a copied loopback callback is replayed with its own Host', async () => {
  const dsh = await dshServer()
  try {
    const host = hostWith({ isTrustedRequest: () => true })
    apply(host.ctx)
    const route = host.routes.get(accountCallbackPath)
    assert.ok(route !== undefined)
    const response = responseCapture()
    await route.handler(requestWith(dsh.server, callbackUrl('code=a&state=b')), response)
    assert.equal(response.status, OK)
    assert.deepEqual(JSON.parse(response.body ?? '{}'), { ok: true })
    assert.deepEqual(dsh.requests, [
      { host: 'localhost:15081', url: '/oauth/callback?code=a&state=b' },
    ])
  } finally {
    dsh.server.close()
  }
})

void test('a callback not on a loopback url is refused before any replay', async () => {
  const dsh = await dshServer()
  try {
    const host = hostWith({ isTrustedRequest: () => true })
    apply(host.ctx)
    const route = host.routes.get(accountCallbackPath)
    assert.ok(route !== undefined)
    const response = responseCapture()
    await route.handler(
      requestWith(
        dsh.server,
        JSON.stringify({ url: 'https://nas.example:5080/oauth/callback?code=a&state=b' }),
      ),
      response,
    )
    assert.equal(response.status, BAD_REQUEST)
    assert.equal(dsh.requests.length, 0)
  } finally {
    dsh.server.close()
  }
})

void test('a non-POST call and a rejected request are both answered without a replay', async () => {
  const dsh = await dshServer()
  try {
    const host = hostWith({ isTrustedRequest: () => false })
    apply(host.ctx)
    const route = host.routes.get(accountCallbackPath)
    assert.ok(route !== undefined)
    const get = responseCapture()
    await route.handler(requestWith(dsh.server, '{}', 'GET'), get)
    assert.equal(get.status, METHOD_NOT_ALLOWED)
    const rejected = responseCapture()
    await route.handler(requestWith(dsh.server, callbackUrl('code=a&state=b')), rejected)
    assert.equal(rejected.status, FORBIDDEN)
    assert.equal(dsh.requests.length, 0)
  } finally {
    dsh.server.close()
  }
})

void test('an aborted paste body is answered, not left as an unhandled rejection', async () => {
  const dsh = await dshServer()
  try {
    const host = hostWith({ isTrustedRequest: () => true })
    apply(host.ctx)
    const route = host.routes.get(accountCallbackPath)
    assert.ok(route !== undefined)
    const request = requestWith(dsh.server, callbackUrl('code=a&state=b')) as Record<
      PropertyKey,
      unknown
    >
    request[Symbol.asyncIterator] = () => ({
      next: () => Promise.reject(new Error('aborted')),
    })
    const response = responseCapture()
    await route.handler(request, response)
    assert.equal(response.status, BAD_REQUEST)
    assert.deepEqual(JSON.parse(response.body ?? '{}'), { ok: false, reason: 'invalid-callback' })
    assert.equal(dsh.requests.length, 0)
  } finally {
    dsh.server.close()
  }
})

void test('a replay the listener cannot accept is reported, not hidden', async () => {
  const dsh = await dshServer()
  dsh.respondWith(GONE)
  try {
    const host = hostWith({ isTrustedRequest: () => true })
    apply(host.ctx)
    const route = host.routes.get(accountCallbackPath)
    assert.ok(route !== undefined)
    const response = responseCapture()
    await route.handler(
      requestWith(
        dsh.server,
        JSON.stringify({ url: 'http://127.0.0.1:15081/oauth/callback?code=a&state=b' }),
      ),
      response,
    )
    assert.equal(response.status, CONFLICT)
    assert.deepEqual(JSON.parse(response.body ?? '{}'), { ok: false, reason: 'not-waiting' })
  } finally {
    dsh.server.close()
  }
})

void test('the trusted marker follows the connection source policy', () => {
  const cases: Array<[Record<string, unknown>, boolean]> = [
    [{ isTrustedRequest: () => true }, true],
    [{ isTrustedRequest: () => false }, false],
    [{ requestRejection: () => undefined }, true],
    [{ requestRejection: () => FORBIDDEN }, false],
    [{}, false],
  ]
  for (const [connection, trusted] of cases) {
    const host = hostWith(connection)
    apply(host.ctx)
    const route = host.routes.get(trustedPath)
    assert.ok(route !== undefined)
    const response = responseCapture()
    route.handler({ method: 'GET' }, response)
    assert.deepEqual(
      JSON.parse(response.body ?? '{}'),
      trusted ? { trusted: true } : { trusted: false, reason: 'request-rejected:403' },
    )
  }
})

// A test certificate whose only name is IP:127.0.0.1 (plus dsh.example so a named-SNI case can
// complete); it exists to prove which name Node verifies against, not to look like a real one.
const TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIBmzCCAUGgAwIBAgIUUUn0WSOHbmjGthjyqOHTsB41s6gwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MTIxNDE1NDY0N1oXDTM2MTIxMTE1
NDY0N1owFDESMBAGA1UEAwwJMTI3LjAuMC4xMFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAExDMeRYnhrhqS7JP7QjnVdxm+XDjbt3Ud6YGFIpN6drclhtR3vj8qVpCa
0cWKYwdiMShsFgOviM8pPAtfMGZ91aNxMG8wHQYDVR0OBBYEFJ02KZHQFvxcwbzH
U/SRRuDdTGHlMB8GA1UdIwQYMBaAFJ02KZHQFvxcwbzHU/SRRuDdTGHlMBwGA1Ud
EQQVMBOHBH8AAAGCC2RzaC5leGFtcGxlMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZI
zj0EAwIDSAAwRQIgVUsFEMpNLvruYftGXn6XswBudNyILyQ0otVxvpj4zE4CIQCp
gNj+qZbhHhQPKdszFTAfC8fd69VbRR/oq4Mv7bK3Mw==
-----END CERTIFICATE-----`

const TLS_KEY = `-----BEGIN EC PRIVATE KEY-----
MHcCAQEEIOQpFNjAAtgzR75In1jKp3PqHe86QkbiT9SPgUB9z+eBoAoGCCqGSM49
AwEHoUQDQgAExDMeRYnhrhqS7JP7QjnVdxm+XDjbt3Ud6YGFIpN6drclhtR3vj8q
VpCa0cWKYwdiMShsFgOviM8pPAtfMGZ91Q==
-----END EC PRIVATE KEY-----`

void test('an HTTPS listener is replayed over TLS, verified against its own name', async () => {
  const previous = getCACertificates('default')
  setDefaultCACertificates([...previous, TLS_CERT])
  const names: unknown[] = []
  const server = createHttpsServer({ cert: TLS_CERT, key: TLS_KEY }, (_request, response) => {
    response.writeHead(FOUND)
    response.end()
  })
  server.on('secureConnection', socket => {
    names.push(socket.servername)
  })
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const host = hostWith({ isTrustedRequest: () => true })
    apply(host.ctx)
    const route = host.routes.get(accountCallbackPath)
    assert.ok(route !== undefined)
    const address = server.address()
    assert.ok(address !== null && typeof address === 'object')
    // An IP Host has no name: SNI stays empty and the certificate is verified against the listener
    // address, not against the loopback authority the callback Host header carries.
    const ip = responseCapture()
    await route.handler(
      requestWith(server, callbackUrl('code=a&state=b'), 'POST', {
        encrypted: true,
        host: `${address.address}:${address.port}`,
      }),
      ip,
    )
    assert.equal(ip.status, OK)
    assert.deepEqual(JSON.parse(ip.body ?? '{}'), { ok: true })
    const named = responseCapture()
    await route.handler(
      requestWith(server, callbackUrl('code=a&state=b'), 'POST', {
        encrypted: true,
        host: `dsh.example:${address.port}`,
      }),
      named,
    )
    assert.equal(named.status, OK)
    assert.deepEqual(JSON.parse(named.body ?? '{}'), { ok: true })
    assert.equal(names.length, 2)
    assert.ok(!names[0])
    assert.equal(names[1], 'dsh.example')
  } finally {
    setDefaultCACertificates(previous)
    server.close()
  }
})
