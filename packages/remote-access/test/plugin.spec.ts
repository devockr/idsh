import { strict as assert } from 'node:assert'
import { mkdtemp, rm } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test as runTest } from 'node:test'

import type { Context } from '@deepseek-ai/cordis'
import type {
  AuthenticationProvider,
  ConnectionTrustRequest,
  PeerScope,
} from '@deepseek-ai/dsh-client-connection'

import { apply } from '../src/index.ts'

const roots: string[] = []
after(async () => {
  await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })))
})

const HTTP_OK = 200
const HTTP_NO_CONTENT = 204
const HTTP_FOUND = 302
const HTTP_NOT_FOUND = 404
const REVOKE_WAIT_MS = 3000

interface RouteRequest {
  method?: string
  url?: string
  headers: ConnectionTrustRequest['headers']
}

type RouteHandler = (request: RouteRequest, response: FakeResponse) => void | Promise<void>
type RequestListener = (
  request: RouteRequest,
  response: FakeResponse,
  next: () => Promise<void>,
) => void | Promise<void>
type UpgradeListener = (
  request: RouteRequest,
  socket: FakeSocket,
  head: Buffer,
  peer: PeerScope | undefined,
  next: () => Promise<void>,
) => void | Promise<void>

interface HostOptions {
  enabled?: boolean
  beginError?: string
  callbackError?: { code: string; message: string }
  login?: string
  allowed?: boolean
  beginBlock?: Promise<void>
  callbackBlock?: Promise<void>
}

interface FakeBroker {
  socketPath: string
  status: {
    enabled: boolean
    beginError?: string
    login: string
    allowed: boolean
  }
  calls: { op: string; args: Record<string, unknown> }[]
  close(): Promise<void>
}

async function startFakeBroker(options: HostOptions = {}): Promise<FakeBroker> {
  const root = await mkdtemp(path.join(tmpdir(), 'idsh-webauth-client-'))
  roots.push(root)
  const socketPath = path.join(root, 'host.sock')
  const status = {
    enabled: options.enabled ?? true,
    ...(options.beginError === undefined ? {} : { beginError: options.beginError }),
    login: options.login ?? 'JounQin',
    allowed: options.allowed ?? true,
  }
  const calls: { op: string; args: Record<string, unknown> }[] = []
  let beginCount = 0
  const server = net.createServer(socket => {
    let buffer = ''
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      let newline: number
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line.trim() === '') {
          continue
        }
        const request = JSON.parse(line) as { op: string; args: Record<string, unknown> }
        calls.push(request)
        if (request.op === 'webAuth.status') {
          socket.write(
            `${JSON.stringify({
              ok: true,
              result: JSON.stringify({ enabled: status.enabled }),
              data: { enabled: status.enabled },
            })}\n`,
          )
        } else if (request.op === 'webAuth.begin') {
          if (status.beginError === undefined) {
            beginCount += 1
            const state = `state-${String(beginCount)}`
            const data = {
              url: `https://github.com/login/oauth/authorize?client_id=cid&state=${state}`,
              state,
            }
            const reply = (): void => {
              socket.write(
                `${JSON.stringify({
                  ok: true,
                  result: JSON.stringify(data),
                  data,
                })}\n`,
              )
            }
            if (options.beginBlock === undefined) {
              reply()
            } else {
              void options.beginBlock.then(reply)
            }
          } else {
            socket.write(
              `${JSON.stringify({
                ok: false,
                error: { code: 'unavailable', message: status.beginError },
              })}\n`,
            )
          }
        } else if (request.op === 'webAuth.callback') {
          if (options.callbackError === undefined) {
            const reply = (): void => {
              const data = { login: status.login, allowed: status.allowed }
              socket.write(
                `${JSON.stringify({
                  ok: true,
                  result: JSON.stringify(data),
                  data,
                })}\n`,
              )
            }
            if (options.callbackBlock === undefined) {
              reply()
            } else {
              void options.callbackBlock.then(reply)
            }
          } else {
            socket.write(
              `${JSON.stringify({
                ok: false,
                error: options.callbackError,
              })}\n`,
            )
          }
        } else {
          socket.write(
            `${JSON.stringify({ ok: false, error: { code: 'unknown-op', message: 'unknown op' } })}\n`,
          )
        }
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => resolve())
  })
  return {
    socketPath,
    status,
    calls,
    close: () =>
      new Promise<void>(resolve => {
        server.close(() => resolve())
      }),
  }
}

class FakeResponse {
  status = 0
  headers: Record<string, string | readonly string[]> = {}
  body: string | undefined
  writeHead(statusCode: number, headers?: Record<string, string | readonly string[]>): this {
    this.status = statusCode
    this.headers = headers ?? {}
    return this
  }
  end(chunk?: string): this {
    if (chunk !== undefined) {
      this.body = chunk
    }
    return this
  }
  cookies(): string[] {
    const value = this.headers['set-cookie']
    if (value === undefined) {
      return []
    }
    return typeof value === 'string' ? [value] : [...value]
  }
}

interface FakePeer {
  readonly id: string
  readonly controller: AbortController
  readonly signal: AbortSignal
  dispose(): Promise<void>
}

interface FakeSocket {
  destroyed: boolean
  closeListeners: (() => void)[]
  once(event: 'close', listener: () => void): void
  destroy(): void
}

interface TestContext {
  ctx: Context
  routes: Map<string, RouteHandler>
  providers: AuthenticationProvider[]
  peers: FakePeer[]
  warnings: string[]
  requestListeners: RequestListener[]
  upgradeListeners: UpgradeListener[]
  cleanups: (() => void | Promise<void>)[]
  emitRequest(request: RouteRequest): Promise<{
    response: FakeResponse
    passed: boolean
  }>
  emitUpgrade(peer: PeerScope | undefined): {
    socket: FakeSocket
    passed: boolean
  }
  cleanup(): Promise<void>
}

function makeContext(
  protocol = 'https:',
  advertisedUrl = protocol === 'https:' ? 'https://dsh.example.test/' : 'http://127.0.0.1:3080/',
): TestContext {
  const routes = new Map<string, RouteHandler>()
  const providers: AuthenticationProvider[] = []
  const peers: FakePeer[] = []
  const warnings: string[] = []
  const requestListeners: RequestListener[] = []
  const upgradeListeners: UpgradeListener[] = []
  const cleanups: (() => void | Promise<void>)[] = []
  const ctx = {
    webServer: {
      protocol,
      register(route: { path: string; handler: RouteHandler }): () => void {
        if (routes.has(route.path)) {
          throw new Error(`duplicate route ${route.path}`)
        }
        routes.set(route.path, route.handler)
        return () => {
          routes.delete(route.path)
        }
      },
    },
    webApp: {
      getAdvertisedUrl(): string {
        return advertisedUrl
      },
    },
    get(name: string): unknown {
      return name === 'webApp' ? { getAdvertisedUrl: () => advertisedUrl } : undefined
    },
    connection: {
      authentication: {
        register(provider: AuthenticationProvider): () => void {
          providers.push(provider)
          return () => {
            const index = providers.indexOf(provider)
            if (index >= 0) {
              providers.splice(index, 1)
            }
          }
        },
      },
      createPeer(): PeerScope {
        const controller = new AbortController()
        const peer: FakePeer = {
          id: `peer-${String(peers.length + 1)}`,
          controller,
          signal: controller.signal,
          dispose: async () => {
            controller.abort()
          },
        }
        peers.push(peer)
        return peer as unknown as PeerScope
      },
    },
    logger: {
      warn(message: string): void {
        warnings.push(message)
      },
    },
    effect(run: () => (() => void | Promise<void>) | void): void {
      const cleanup = run()
      if (cleanup !== undefined) {
        cleanups.push(cleanup)
      }
    },
    on(
      event: 'webserver/request' | 'webserver/upgrade',
      listener: RequestListener | UpgradeListener,
    ): void {
      if (event === 'webserver/request') {
        requestListeners.push(listener as RequestListener)
      } else {
        upgradeListeners.push(listener as UpgradeListener)
      }
    },
  } as unknown as Context
  return {
    ctx,
    routes,
    providers,
    peers,
    warnings,
    requestListeners,
    upgradeListeners,
    cleanups,
    async emitRequest(request) {
      const response = new FakeResponse()
      let passed = false
      let index = 0
      const dispatch = async (): Promise<void> => {
        const listener = requestListeners[index]
        index += 1
        if (listener === undefined) {
          passed = true
          return
        }
        await listener(request, response, dispatch)
      }
      await dispatch()
      return { response, passed }
    },
    emitUpgrade(peer) {
      const socket: FakeSocket = {
        destroyed: false,
        closeListeners: [],
        once(event, listener) {
          if (event === 'close') {
            this.closeListeners.push(listener)
          }
        },
        destroy() {
          if (!this.destroyed) {
            this.destroyed = true
            for (const listener of this.closeListeners) {
              listener()
            }
          }
        },
      }
      let passed = false
      let index = 0
      const request = { method: 'GET', url: '/api/remote.mux', headers: {} }
      const dispatch = async (): Promise<void> => {
        const listener = upgradeListeners[index]
        index += 1
        if (listener === undefined) {
          passed = true
          return
        }
        await listener(request, socket, Buffer.alloc(0), peer, dispatch)
      }
      void dispatch()
      return { socket, passed }
    },
    async cleanup() {
      for (const cleanup of cleanups.splice(0)) {
        await cleanup()
      }
    },
  }
}

async function callRoute(
  routes: TestContext['routes'],
  pathname: string,
  request: RouteRequest,
): Promise<FakeResponse> {
  const handler = routes.get(pathname)
  assert.ok(handler !== undefined, `route ${pathname} registered`)
  const response = new FakeResponse()
  await handler(request, response)
  return response
}

async function callCallback(test: TestContext, request: RouteRequest): Promise<FakeResponse> {
  const result = await test.emitRequest(request)
  assert.equal(result.passed, false)
  return result.response
}

function cookieFrom(response: FakeResponse, name: string): string | undefined {
  for (const cookie of response.cookies()) {
    const [pair] = cookie.split(';')
    const equals = pair.indexOf('=')
    if (pair.slice(0, equals) === name) {
      return pair.slice(equals + 1)
    }
  }
  return undefined
}

function assertLoginLanding(response: FakeResponse, target: string): void {
  assert.equal(response.status, HTTP_OK)
  assert.equal(response.headers['location'], undefined)
  assert.match(String(response.headers['content-type']), /^text\/html/u)
  assert.ok((response.body ?? '').includes(`location.replace(${JSON.stringify(target)})`))
}

void runTest('GitHub login flow creates and revokes a Peer for an allowed account', async () => {
  const broker = await startFakeBroker()
  const test = makeContext()
  await apply(test.ctx, { socketPath: broker.socketPath, refreshMs: 60_000 })
  try {
    const anonymous = await test.emitRequest({
      method: 'GET',
      url: '/workspace?id=1',
      headers: { accept: 'text/html' },
    })
    assert.equal(anonymous.passed, false)
    assert.equal(anonymous.response.status, HTTP_FOUND)
    assert.equal(anonymous.response.headers['location'], '/auth/login?next=%2Fworkspace%3Fid%3D1')

    const spoofedCookie = await test.emitRequest({
      method: 'GET',
      url: '/workspace',
      headers: { accept: 'text/html', cookie: 'x=dsh-auth-' },
    })
    assert.equal(spoofedCookie.passed, false)
    assert.equal(spoofedCookie.response.status, HTTP_FOUND)
    const emergencyCookie = await test.emitRequest({
      method: 'GET',
      url: '/workspace',
      headers: { accept: 'text/html', cookie: 'dsh-auth-emergency=value' },
    })
    assert.equal(emergencyCookie.passed, true)

    const page = await callRoute(test.routes, '/auth/login', {
      method: 'GET',
      url: '/auth/login?next=%2Fworkspace%3Fid%3D1',
      headers: {},
    })
    assert.equal(page.status, HTTP_OK)
    assert.match(page.body ?? '', /GitHub 登录/u)
    assert.match(page.body ?? '', /name="next" value="\/workspace\?id=1"/u)

    const inheritedError = await callRoute(test.routes, '/auth/login', {
      method: 'GET',
      url: '/auth/login?error=constructor',
      headers: {},
    })
    assert.equal(inheritedError.status, HTTP_OK)
    assert.doesNotMatch(inheritedError.body ?? '', /role="alert"/u)

    const begin = await callRoute(test.routes, '/auth/github/login', {
      method: 'GET',
      url: '/auth/github/login?next=%2Fworkspace%3Fid%3D1',
      headers: {},
    })
    assert.equal(begin.status, HTTP_FOUND)
    assert.match(
      String(begin.headers['location']),
      /^https:\/\/github\.com\/login\/oauth\/authorize\?/u,
    )
    assert.equal(cookieFrom(begin, 'dsh-github-state'), 'state-1')
    assert.equal(cookieFrom(begin, 'dsh-github-next'), '%2Fworkspace%3Fid%3D1')
    const beginCall = broker.calls.find(call => call.op === 'webAuth.begin')
    assert.deepEqual(beginCall?.args, {
      redirectUri: 'https://dsh.example.test/auth/github/callback',
    })
    const stateCookie = begin.cookies().find(cookie => cookie.startsWith('dsh-github-state=')) ?? ''
    assert.match(stateCookie, /Path=\/auth/u)
    assert.match(stateCookie, /HttpOnly/u)
    assert.match(stateCookie, /SameSite=Lax/u)
    assert.match(stateCookie, /Secure/u)

    const badState = await callCallback(test, {
      method: 'GET',
      url: '/auth/github/callback?code=ok&state=state-1',
      headers: { cookie: 'dsh-github-state=other; dsh-github-next=%2Fworkspace' },
    })
    assert.equal(badState.status, HTTP_FOUND)
    assert.equal(badState.headers['location'], '/auth/login?error=state&next=%2Fworkspace')
    assert.equal(cookieFrom(badState, 'dsh-github-session'), undefined)

    const callback = await callCallback(test, {
      method: 'GET',
      url: '/auth/github/callback?code=code-1&state=state-1',
      headers: { cookie: 'dsh-github-state=state-1; dsh-github-next=%2Fworkspace%3Fid%3D1' },
    })
    assertLoginLanding(callback, '/workspace?id=1')
    const sessionId = cookieFrom(callback, 'dsh-github-session')
    assert.ok(sessionId !== undefined && sessionId.length > 30)
    assert.equal(test.peers.length, 1)
    const callbackCall = broker.calls.find(call => call.op === 'webAuth.callback')
    assert.deepEqual(callbackCall?.args, { code: 'code-1', state: 'state-1' })

    const authRequest: ConnectionTrustRequest = {
      headers: { cookie: `dsh-github-session=${sessionId}` },
    }
    assert.equal(test.providers[0].authenticate(authRequest), test.peers[0])

    const authenticated = await test.emitRequest({
      method: 'GET',
      url: '/',
      headers: { accept: 'text/html', cookie: `dsh-github-session=${sessionId}` },
    })
    assert.equal(authenticated.passed, true)

    const { socket } = test.emitUpgrade(test.peers[0] as unknown as PeerScope)
    assert.equal(socket.destroyed, false)

    const logout = await callRoute(test.routes, '/auth/logout', {
      method: 'POST',
      url: '/auth/logout',
      headers: { cookie: `dsh-github-session=${sessionId}` },
    })
    assert.equal(logout.status, HTTP_NO_CONTENT)
    assert.equal(cookieFrom(logout, 'dsh-github-session'), '')
    assert.equal(socket.destroyed, true)
    assert.equal(test.peers[0].signal.aborted, true)
    assert.equal(test.providers[0].authenticate(authRequest), undefined)
  } finally {
    await test.cleanup()
    await broker.close()
  }
})

void runTest(
  'GitHub callback from a cross-site redirect is handled before dsh admission',
  async () => {
    const broker = await startFakeBroker()
    const test = makeContext()
    await apply(test.ctx, { socketPath: broker.socketPath })
    try {
      const begin = await callRoute(test.routes, '/auth/github/login', {
        method: 'GET',
        url: '/auth/github/login?next=%2Fworkspace',
        headers: {},
      })
      const state = cookieFrom(begin, 'dsh-github-state')
      assert.ok(state !== undefined)
      const { response, passed } = await test.emitRequest({
        method: 'GET',
        url: `/auth/github/callback?code=code-1&state=${state}`,
        headers: {
          'sec-fetch-site': 'cross-site',
          origin: 'https://github.com',
          cookie: `dsh-github-state=${state}; dsh-github-next=%2Fworkspace`,
        },
      })
      assert.equal(passed, false)
      assertLoginLanding(response, '/workspace')
      assert.ok(cookieFrom(response, 'dsh-github-session') !== undefined)
    } finally {
      await test.cleanup()
      await broker.close()
    }
  },
)

void runTest(
  'login derives the callback from the advertised URL including a mount prefix',
  async () => {
    const broker = await startFakeBroker()
    const test = makeContext('http:', 'https://nas.example.test/dsh/')
    await apply(test.ctx, { socketPath: broker.socketPath, refreshMs: 60_000 })
    try {
      const page = await callRoute(test.routes, '/auth/login', {
        method: 'GET',
        url: '/auth/login?next=%2Fworkspace',
        headers: {},
      })
      assert.equal(page.status, HTTP_OK)
      assert.match(page.body ?? '', /action="\/dsh\/auth\/github\/login"/u)

      const anonymous = await test.emitRequest({
        method: 'GET',
        url: '/workspace?tab=1',
        headers: { accept: 'text/html' },
      })
      assert.equal(anonymous.passed, false)
      assert.equal(
        anonymous.response.headers['location'],
        '/dsh/auth/login?next=%2Fworkspace%3Ftab%3D1',
      )

      const begin = await callRoute(test.routes, '/auth/github/login', {
        method: 'GET',
        url: '/auth/github/login?next=%2Fworkspace',
        headers: {},
      })
      assert.equal(begin.status, HTTP_FOUND)
      const beginCall = broker.calls.find(call => call.op === 'webAuth.begin')
      assert.deepEqual(beginCall?.args, {
        redirectUri: 'https://nas.example.test/dsh/auth/github/callback',
      })
      const stateCookie =
        begin.cookies().find(cookie => cookie.startsWith('dsh-github-state=')) ?? ''
      assert.match(stateCookie, /Path=\/dsh\/auth/u)
      assert.match(stateCookie, /Secure/u)

      const state = cookieFrom(begin, 'dsh-github-state')
      assert.ok(state !== undefined)
      const callback = await callCallback(test, {
        method: 'GET',
        url: `/auth/github/callback?code=code-1&state=${state}`,
        headers: {
          cookie: `dsh-github-state=${state}; dsh-github-next=%2Fworkspace`,
        },
      })
      assertLoginLanding(callback, '/dsh/workspace')
      const sessionId = cookieFrom(callback, 'dsh-github-session')
      assert.ok(sessionId !== undefined)
      const sessionCookie =
        callback.cookies().find(cookie => cookie.startsWith('dsh-github-session=')) ?? ''
      assert.match(sessionCookie, /Path=\/dsh\//u)
      assert.match(sessionCookie, /Secure/u)

      const logout = await callRoute(test.routes, '/auth/logout', {
        method: 'POST',
        url: '/auth/logout',
        headers: { cookie: `dsh-github-session=${sessionId}` },
      })
      assert.equal(logout.status, HTTP_NO_CONTENT)
      const cleared =
        logout.cookies().find(cookie => cookie.startsWith('dsh-github-session=')) ?? ''
      assert.match(cleared, /Path=\/dsh\//u)
    } finally {
      await test.cleanup()
      await broker.close()
    }
  },
)

void runTest('a protocol-relative next target is rejected after normalization', async () => {
  const broker = await startFakeBroker()
  const test = makeContext()
  await apply(test.ctx, { socketPath: broker.socketPath })
  try {
    const page = await callRoute(test.routes, '/auth/login', {
      method: 'GET',
      url: '/auth/login?next=%2F..%2F%2Fevil.example',
      headers: {},
    })
    assert.equal(page.status, HTTP_OK)
    assert.doesNotMatch(page.body ?? '', /evil\.example/u)

    const begin = await callRoute(test.routes, '/auth/github/login', {
      method: 'GET',
      url: '/auth/github/login',
      headers: {},
    })
    const state = cookieFrom(begin, 'dsh-github-state')
    assert.ok(state !== undefined)
    const callback = await callCallback(test, {
      method: 'GET',
      url: `/auth/github/callback?code=code-1&state=${state}`,
      headers: {
        cookie: `dsh-github-state=${state}; dsh-github-next=%2F..%2F%2Fevil.example`,
      },
    })
    assertLoginLanding(callback, '/')
    assert.doesNotMatch(callback.body ?? '', /evil\.example/u)
  } finally {
    await test.cleanup()
    await broker.close()
  }
})

void runTest('a disallowed GitHub login is refused without creating a Peer', async () => {
  const broker = await startFakeBroker({ allowed: false, login: 'stranger' })
  const test = makeContext()
  await apply(test.ctx, { socketPath: broker.socketPath })
  try {
    const begin = await callRoute(test.routes, '/auth/github/login', {
      method: 'GET',
      url: '/auth/github/login?next=%2Fneeds%2Flogin',
      headers: {},
    })
    const state = cookieFrom(begin, 'dsh-github-state')
    assert.ok(state !== undefined)
    const callback = await callCallback(test, {
      method: 'GET',
      url: `/auth/github/callback?code=code-1&state=${state}`,
      headers: { cookie: `dsh-github-state=${state}; dsh-github-next=%2Fneeds%2Flogin` },
    })
    assert.equal(callback.status, HTTP_FOUND)
    assert.equal(
      callback.headers['location'],
      '/auth/login?error=not-allowed&next=%2Fneeds%2Flogin',
    )
    assert.equal(cookieFrom(callback, 'dsh-github-session'), undefined)
    assert.equal(test.peers.length, 0)
    assert.equal(test.providers[0].authenticate({ headers: {} }), undefined)
  } finally {
    await test.cleanup()
    await broker.close()
  }
})

void runTest('an inactive broker leaves login routes closed and navigation untouched', async () => {
  const broker = await startFakeBroker({ enabled: false })
  const test = makeContext()
  await apply(test.ctx, { socketPath: broker.socketPath })
  try {
    const login = await callRoute(test.routes, '/auth/login', {
      method: 'GET',
      url: '/auth/login',
      headers: {},
    })
    assert.equal(login.status, HTTP_NOT_FOUND)
    const begin = await callRoute(test.routes, '/auth/github/login', {
      method: 'GET',
      url: '/auth/github/login',
      headers: {},
    })
    assert.equal(begin.status, HTTP_NOT_FOUND)
    const navigation = await test.emitRequest({
      method: 'GET',
      url: '/',
      headers: { accept: 'text/html' },
    })
    assert.equal(navigation.passed, true)
    assert.equal(test.providers[0].authenticate({ headers: {} }), undefined)
  } finally {
    await test.cleanup()
    await broker.close()
  }
})

void runTest(
  'disabling webAuth on the host revokes existing logins on the next refresh',
  async () => {
    const broker = await startFakeBroker()
    const test = makeContext()
    await apply(test.ctx, { socketPath: broker.socketPath, refreshMs: 1000 })
    try {
      const begin = await callRoute(test.routes, '/auth/github/login', {
        method: 'GET',
        url: '/auth/github/login',
        headers: {},
      })
      const state = cookieFrom(begin, 'dsh-github-state')
      const callback = await callCallback(test, {
        method: 'GET',
        url: `/auth/github/callback?code=code-1&state=${state}`,
        headers: { cookie: `dsh-github-state=${state}` },
      })
      const sessionId = cookieFrom(callback, 'dsh-github-session')
      assert.ok(sessionId !== undefined)
      const request: ConnectionTrustRequest = {
        headers: { cookie: `dsh-github-session=${sessionId}` },
      }
      assert.equal(test.providers[0].authenticate(request), test.peers[0])
      broker.status.enabled = false
      const started = Date.now()
      while (test.providers[0].authenticate(request) !== undefined) {
        if (Date.now() - started > REVOKE_WAIT_MS) {
          throw new Error('existing login was not revoked after status refresh')
        }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.equal(test.peers[0].signal.aborted, true)
      const login = await callRoute(test.routes, '/auth/login', {
        method: 'GET',
        url: '/auth/login',
        headers: {},
      })
      assert.equal(login.status, HTTP_NOT_FOUND)
    } finally {
      await test.cleanup()
      await broker.close()
    }
  },
)

void runTest(
  'a stalled Peer cleanup does not block status refreshes or login revocation',
  async () => {
    const broker = await startFakeBroker()
    const test = makeContext()
    const realNow = Date.now
    let offset = 0
    Date.now = () => realNow() + offset
    await apply(test.ctx, {
      socketPath: broker.socketPath,
      refreshMs: 1000,
      sessionDays: 1,
    })
    const login = async (): Promise<string> => {
      const begin = await callRoute(test.routes, '/auth/github/login', {
        method: 'GET',
        url: '/auth/github/login',
        headers: {},
      })
      const state = cookieFrom(begin, 'dsh-github-state')
      assert.ok(state !== undefined)
      const callback = await callCallback(test, {
        method: 'GET',
        url: `/auth/github/callback?code=code-1&state=${state}`,
        headers: { cookie: `dsh-github-state=${state}` },
      })
      const sessionId = cookieFrom(callback, 'dsh-github-session')
      assert.ok(sessionId !== undefined)
      return sessionId
    }
    const stall = (peer: FakePeer): void => {
      peer.dispose = () => {
        peer.controller.abort()
        return new Promise<void>(() => undefined)
      }
    }
    try {
      await login()
      stall(test.peers[0])
      offset = 2 * 24 * 60 * 60 * 1000
      const liveSession = await login()
      stall(test.peers[1])
      const request: ConnectionTrustRequest = {
        headers: { cookie: `dsh-github-session=${liveSession}` },
      }
      assert.equal(test.providers[0].authenticate(request), test.peers[1])
      broker.status.enabled = false
      const started = Date.now()
      while (test.providers[0].authenticate(request) !== undefined) {
        if (Date.now() - started > REVOKE_WAIT_MS) {
          throw new Error('a stalled Peer cleanup blocked login revocation')
        }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      assert.equal(test.peers[1].signal.aborted, true)
      broker.status.enabled = true
      const waitStarted = Date.now()
      while (Date.now() - waitStarted < REVOKE_WAIT_MS) {
        const loginPage = await callRoute(test.routes, '/auth/login', {
          method: 'GET',
          url: '/auth/login',
          headers: {},
        })
        if (loginPage.status === HTTP_OK) {
          return
        }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      throw new Error('a stalled Peer cleanup blocked the next status refresh')
    } finally {
      Date.now = realNow
      for (const peer of test.peers) {
        peer.dispose = async () => {
          peer.controller.abort()
        }
      }
      await test.cleanup()
      await broker.close()
    }
  },
)

void runTest('logout does not wait for Peer disposal', async () => {
  const broker = await startFakeBroker()
  const test = makeContext()
  await apply(test.ctx, { socketPath: broker.socketPath })
  try {
    const begin = await callRoute(test.routes, '/auth/github/login', {
      method: 'GET',
      url: '/auth/github/login',
      headers: {},
    })
    const state = cookieFrom(begin, 'dsh-github-state')
    assert.ok(state !== undefined)
    const callback = await callCallback(test, {
      method: 'GET',
      url: `/auth/github/callback?code=code-1&state=${state}`,
      headers: { cookie: `dsh-github-state=${state}` },
    })
    const sessionId = cookieFrom(callback, 'dsh-github-session')
    assert.ok(sessionId !== undefined)
    const peer = test.peers[0]
    peer.dispose = () => {
      peer.controller.abort()
      return new Promise<void>(() => undefined)
    }
    const request: ConnectionTrustRequest = {
      headers: { cookie: `dsh-github-session=${sessionId}` },
    }
    assert.equal(test.providers[0].authenticate(request), peer)
    let timer: ReturnType<typeof setTimeout> | undefined
    const logout = await Promise.race([
      callRoute(test.routes, '/auth/logout', {
        method: 'POST',
        url: '/auth/logout',
        headers: { cookie: `dsh-github-session=${sessionId}` },
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error('logout waited for Peer disposal'))
        }, REVOKE_WAIT_MS)
      }),
    ]).finally(() => {
      if (timer !== undefined) {
        clearTimeout(timer)
      }
    })
    assert.equal(logout.status, HTTP_NO_CONTENT)
    assert.equal(test.providers[0].authenticate(request), undefined)
  } finally {
    for (const peer of test.peers) {
      peer.dispose = async () => {
        peer.controller.abort()
      }
    }
    await test.cleanup()
    await broker.close()
  }
})

void runTest('a failed begin answers with a login error instead of an open redirect', async () => {
  const broker = await startFakeBroker({ beginError: 'GitHub is unreachable' })
  const test = makeContext()
  await apply(test.ctx, { socketPath: broker.socketPath })
  try {
    const begin = await callRoute(test.routes, '/auth/github/login', {
      method: 'GET',
      url: '/auth/github/login?next=%2Ftarget',
      headers: {},
    })
    assert.equal(begin.status, HTTP_FOUND)
    assert.equal(begin.headers['location'], '/auth/login?error=failed&next=%2Ftarget')
    assert.equal(begin.cookies().length, 0)
    assert.match(test.warnings.join('\n'), /GitHub is unreachable/u)
  } finally {
    await test.cleanup()
    await broker.close()
  }
})

void runTest(
  'a callback refused by the broker quota keeps the login state for a retry',
  async () => {
    const broker = await startFakeBroker({
      callbackError: { code: 'too-many-requests', message: 'webAuth.callback is rate-limited' },
    })
    const test = makeContext()
    await apply(test.ctx, { socketPath: broker.socketPath })
    try {
      const begin = await callRoute(test.routes, '/auth/github/login', {
        method: 'GET',
        url: '/auth/github/login?next=%2Fneeds%2Flogin',
        headers: {},
      })
      const state = cookieFrom(begin, 'dsh-github-state')
      assert.ok(state !== undefined)
      const callback = await callCallback(test, {
        method: 'GET',
        url: `/auth/github/callback?code=code-1&state=${state}`,
        headers: {
          cookie: `dsh-github-state=${state}; dsh-github-next=%2Fneeds%2Flogin`,
        },
      })
      assert.equal(callback.status, HTTP_FOUND)
      assert.equal(callback.headers['location'], '/auth/login?error=busy&next=%2Fneeds%2Flogin')
      assert.equal(callback.cookies().length, 0)
      assert.equal(test.peers.length, 0)
      assert.match(test.warnings.join('\n'), /rate-limited/u)
    } finally {
      await test.cleanup()
      await broker.close()
    }
  },
)

void runTest(
  'a login begin started before a disable and re-enable does not hand off to GitHub',
  async () => {
    let releaseBegin!: () => void
    const beginBlock = new Promise<void>(resolve => {
      releaseBegin = resolve
    })
    const broker = await startFakeBroker({ beginBlock })
    const test = makeContext()
    await apply(test.ctx, { socketPath: broker.socketPath, refreshMs: 1000 })
    try {
      const beginPromise = callRoute(test.routes, '/auth/github/login', {
        method: 'GET',
        url: '/auth/github/login?next=%2Fneeds%2Flogin',
        headers: {},
      })
      const started = Date.now()
      while (!broker.calls.some(call => call.op === 'webAuth.begin')) {
        if (Date.now() - started > REVOKE_WAIT_MS) {
          throw new Error('the login begin never reached the host broker')
        }
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      const waitForLogin = async (expected: number): Promise<void> => {
        const waitStarted = Date.now()
        while (Date.now() - waitStarted < REVOKE_WAIT_MS) {
          const login = await callRoute(test.routes, '/auth/login', {
            method: 'GET',
            url: '/auth/login',
            headers: {},
          })
          if (login.status === expected) {
            return
          }
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        throw new Error(`login route did not answer ${String(expected)} after the refresh`)
      }
      broker.status.enabled = false
      await waitForLogin(HTTP_NOT_FOUND)
      broker.status.enabled = true
      await waitForLogin(HTTP_OK)
      releaseBegin()
      const begin = await beginPromise
      assert.equal(begin.status, HTTP_FOUND)
      assert.equal(begin.headers['location'], '/auth/login?error=failed&next=%2Fneeds%2Flogin')
      assert.equal(begin.cookies().length, 0)
      assert.equal(test.peers.length, 0)
    } finally {
      releaseBegin()
      await test.cleanup()
      await broker.close()
    }
  },
)

void runTest(
  'a callback started before a disable and re-enable does not create a session',
  async () => {
    let releaseCallback!: () => void
    const callbackBlock = new Promise<void>(resolve => {
      releaseCallback = resolve
    })
    const broker = await startFakeBroker({ callbackBlock })
    const test = makeContext()
    await apply(test.ctx, { socketPath: broker.socketPath, refreshMs: 1000 })
    try {
      const begin = await callRoute(test.routes, '/auth/github/login', {
        method: 'GET',
        url: '/auth/github/login',
        headers: {},
      })
      const state = cookieFrom(begin, 'dsh-github-state')
      assert.ok(state !== undefined)
      const callbackPromise = callCallback(test, {
        method: 'GET',
        url: `/auth/github/callback?code=code-1&state=${state}`,
        headers: { cookie: `dsh-github-state=${state}` },
      })
      const started = Date.now()
      while (!broker.calls.some(call => call.op === 'webAuth.callback')) {
        if (Date.now() - started > REVOKE_WAIT_MS) {
          throw new Error('the callback never reached the host broker')
        }
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      const waitForLogin = async (expected: number): Promise<void> => {
        const waitStarted = Date.now()
        while (Date.now() - waitStarted < REVOKE_WAIT_MS) {
          const login = await callRoute(test.routes, '/auth/login', {
            method: 'GET',
            url: '/auth/login',
            headers: {},
          })
          if (login.status === expected) {
            return
          }
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        throw new Error(`login route did not answer ${String(expected)} after the refresh`)
      }
      broker.status.enabled = false
      await waitForLogin(HTTP_NOT_FOUND)
      broker.status.enabled = true
      await waitForLogin(HTTP_OK)
      releaseCallback()
      const callback = await callbackPromise
      assert.equal(callback.status, HTTP_FOUND)
      assert.equal(callback.headers['location'], '/auth/login?error=failed&next=%2F')
      assert.equal(cookieFrom(callback, 'dsh-github-session'), undefined)
      assert.equal(test.peers.length, 0)
    } finally {
      releaseCallback()
      await test.cleanup()
      await broker.close()
    }
  },
)

void runTest(
  'a callback that finishes after login is disabled does not create a session',
  async () => {
    let releaseCallback!: () => void
    const callbackBlock = new Promise<void>(resolve => {
      releaseCallback = resolve
    })
    const broker = await startFakeBroker({ callbackBlock })
    const test = makeContext()
    await apply(test.ctx, { socketPath: broker.socketPath, refreshMs: 1000 })
    try {
      const begin = await callRoute(test.routes, '/auth/github/login', {
        method: 'GET',
        url: '/auth/github/login',
        headers: {},
      })
      const state = cookieFrom(begin, 'dsh-github-state')
      assert.ok(state !== undefined)
      broker.status.enabled = false
      const callbackPromise = callCallback(test, {
        method: 'GET',
        url: `/auth/github/callback?code=code-1&state=${state}`,
        headers: { cookie: `dsh-github-state=${state}` },
      })
      const started = Date.now()
      while (Date.now() - started < REVOKE_WAIT_MS) {
        const login = await callRoute(test.routes, '/auth/login', {
          method: 'GET',
          url: '/auth/login',
          headers: {},
        })
        if (login.status === HTTP_NOT_FOUND) {
          break
        }
        await new Promise(resolve => setTimeout(resolve, 50))
      }
      releaseCallback()
      const callback = await callbackPromise
      assert.equal(callback.status, HTTP_FOUND)
      assert.equal(callback.headers['location'], '/auth/login?error=failed&next=%2F')
      assert.equal(cookieFrom(callback, 'dsh-github-session'), undefined)
      assert.equal(test.peers.length, 0)
    } finally {
      releaseCallback()
      await test.cleanup()
      await broker.close()
    }
  },
)
