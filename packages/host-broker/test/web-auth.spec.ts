import { strict as assert } from 'node:assert'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import { parseHostConfig, startBroker } from '@idsh/host-broker'

import { createWebAuthRuntime, type WebAuthGithubConfig } from '../src/web-auth.ts'

const roots: string[] = []
after(async () => {
  await Promise.all(roots.map(root => rm(root, { recursive: true, force: true })))
})

const baseGithub: WebAuthGithubConfig = {
  clientId: 'client-id',
  clientSecret: 'client-secret',
  allowedUsers: ['JounQin'],
}
const REDIRECT_URI = 'https://nas.example.test/auth/github/callback'
const START_TIME_MS = 1_000_000
const EXPIRED_AFTER_MINUTES = 11
const EXPIRED_AFTER_MS = EXPIRED_AFTER_MINUTES * 60 * 1000

interface Answer {
  readonly ok: boolean
  readonly result?: string
  readonly data?: unknown
  readonly error?: { readonly code?: string; readonly message?: string }
}

function request(socketPath: string, op: string, args: Record<string, unknown>): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath)
    let buffer = ''
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ op, args })}\n`)
    })
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline === -1) {
        return
      }
      socket.destroy()
      resolve(JSON.parse(buffer.slice(0, newline)) as Answer)
    })
    socket.once('error', reject)
  })
}

async function host(socketPath?: string): Promise<{
  root: string
  socketPath: string
  auditPath: string
  logDir: string
  procDir: string
}> {
  const root = await mkdtemp(path.join(tmpdir(), 'idsh-webauth-'))
  roots.push(root)
  const logDir = path.join(root, 'log')
  const procDir = path.join(root, 'proc')
  await mkdir(logDir)
  await mkdir(procDir)
  return {
    root,
    logDir,
    procDir,
    socketPath: socketPath ?? path.join(root, 'sock', 'host.sock'),
    auditPath: path.join(root, 'audit.jsonl'),
  }
}

void test('webAuth config accepts GitHub settings and refuses unsafe or incomplete ones', () => {
  const parsed = parseHostConfig(`webAuth:
  github:
    clientId: client-id
    clientSecret: client-secret
    allowedUsers: [JounQin]
`)
  assert.deepEqual(parsed.webAuth, { github: baseGithub })
  const fromFile = parseHostConfig(`webAuth:
  github:
    clientId: cid
    clientSecretPath: /etc/idsh/github-secret
    allowedUsers: [JounQin]
`)
  assert.equal(fromFile.webAuth?.github.clientSecretPath, '/etc/idsh/github-secret')
  const cases: [string, RegExp][] = [
    [
      `webAuth:\n  github:\n    clientId: cid\n    allowedUsers: [JounQin]\n`,
      /needs clientSecret or clientSecretPath/u,
    ],
    [
      `webAuth:\n  github:\n    clientId: cid\n    clientSecret: a\n    clientSecretPath: /etc/secret\n    allowedUsers: [JounQin]\n`,
      /only one of clientSecret and clientSecretPath/u,
    ],
    [
      `webAuth:\n  github:\n    clientId: cid\n    clientSecret: a\n    allowedUsers: []\n`,
      /non-empty list/u,
    ],
    [
      `webAuth:\n  github:\n    clientId: cid\n    clientSecret: a\n    allowedUsers: [JounQin]\n    extra: 1\n`,
      /unknown key/u,
    ],
    [
      `webAuth:\n  github:\n    clientId: cid\n    clientSecret: a\n    allowedUsers: [JounQin]\n    redirectUri: https://nas.example.test/auth/github/callback\n`,
      /unknown key/u,
    ],
  ]
  for (const [text, pattern] of cases) {
    assert.throws(() => parseHostConfig(text), pattern)
  }
})

void test('webAuth runtime begins a login and verifies the allowed GitHub login', async t => {
  const calls: { url: string; init?: RequestInit }[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, ...(init === undefined ? {} : { init }) })
    if (url === 'https://github.com/login/oauth/access_token') {
      return Response.json({ access_token: 'token-1', token_type: 'bearer', scope: '' })
    }
    if (url === 'https://api.github.com/user') {
      return Response.json({ login: 'jounqin' })
    }
    throw new Error(`unexpected fetch ${url}`)
  })
  const runtime = createWebAuthRuntime({ github: baseGithub })
  const begin = runtime.begin(REDIRECT_URI)
  const url = new URL(begin.url)
  assert.equal(url.origin + url.pathname, 'https://github.com/login/oauth/authorize')
  assert.equal(url.searchParams.get('client_id'), 'client-id')
  assert.equal(url.searchParams.get('redirect_uri'), REDIRECT_URI)
  assert.equal(url.searchParams.get('state'), begin.state)
  assert.equal(url.searchParams.get('scope'), null)
  assert.notEqual(runtime.begin(REDIRECT_URI).state, begin.state)

  const identity = await runtime.complete('code-1', begin.state)
  assert.deepEqual(identity, { login: 'jounqin', allowed: true })
  assert.equal(calls.length, 2)
  assert.equal(calls[0].url, 'https://github.com/login/oauth/access_token')
  const exchange = JSON.parse(String(calls[0].init?.body)) as Record<string, unknown>
  assert.deepEqual(exchange, {
    client_id: 'client-id',
    client_secret: 'client-secret',
    code: 'code-1',
    redirect_uri: REDIRECT_URI,
  })
  assert.equal(calls[1].url, 'https://api.github.com/user')
  const headers = new Headers(calls[1].init?.headers)
  assert.equal(headers.get('authorization'), 'Bearer token-1')

  await assert.rejects(() => runtime.complete('code-1', begin.state), /state is unknown/u)
})

void test('webAuth runtime validates the callback URL and reuses it per login', async t => {
  const seen: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === 'https://github.com/login/oauth/access_token') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      seen.push(String(body['redirect_uri']))
      return Response.json({ access_token: 'token' })
    }
    return Response.json({ login: 'JounQin' })
  })
  const runtime = createWebAuthRuntime({ github: baseGithub })
  assert.throws(
    () => runtime.begin('http://nas.example.test/auth/github/callback'),
    /must use https/u,
  )
  assert.throws(
    () => runtime.begin('https://user:pass@nas.example.test/auth/github/callback'),
    /must not carry credentials/u,
  )
  assert.throws(() => runtime.begin('https://nas.example.test/wrong'), /must end with/u)
  assert.throws(
    () => runtime.begin('https://nas.example.test/auth/github/callback?x=1'),
    /must not carry a query/u,
  )

  const loopback = runtime.begin('http://127.0.0.1:3080/auth/github/callback')
  const prefixed = runtime.begin('https://nas.example.test/prefix/auth/github/callback')
  assert.equal(
    new URL(loopback.url).searchParams.get('redirect_uri'),
    'http://127.0.0.1:3080/auth/github/callback',
  )
  assert.equal(
    new URL(prefixed.url).searchParams.get('redirect_uri'),
    'https://nas.example.test/prefix/auth/github/callback',
  )
  await runtime.complete('code-loopback', loopback.state)
  await runtime.complete('code-prefixed', prefixed.state)
  assert.deepEqual(seen, [
    'http://127.0.0.1:3080/auth/github/callback',
    'https://nas.example.test/prefix/auth/github/callback',
  ])
})

void test('webAuth runtime refuses a disallowed login, a bad token and an expired state', async t => {
  let now = START_TIME_MS
  let response: (input: string | URL | Request) => Response = input =>
    String(input) === 'https://github.com/login/oauth/access_token'
      ? Response.json({ access_token: 'token' })
      : Response.json({ login: 'someone-else' })
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => response(input))
  const runtime = createWebAuthRuntime({ github: baseGithub }, { now: () => now })
  const first = runtime.begin(REDIRECT_URI)
  assert.deepEqual(await runtime.complete('code', first.state), {
    login: 'someone-else',
    allowed: false,
  })

  response = () =>
    Response.json({
      error: 'bad_verification_code',
      error_description: 'The code passed is incorrect or expired.',
    })
  const failing = createWebAuthRuntime({ github: baseGithub })
  const second = failing.begin(REDIRECT_URI)
  await assert.rejects(
    () => failing.complete('bad', second.state),
    /The code passed is incorrect or expired\./u,
  )

  response = () => new Response('not reached', { status: 500 })
  const expiring = createWebAuthRuntime({ github: baseGithub }, { now: () => now })
  const third = expiring.begin(REDIRECT_URI)
  now += EXPIRED_AFTER_MS
  await assert.rejects(() => expiring.complete('code', third.state), /expired/u)
})

void test('webAuth runtime reads the client secret from an absolute file', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'idsh-webauth-secret-'))
  roots.push(dir)
  const secretPath = path.join(dir, 'secret')
  await writeFile(secretPath, 'file-secret\n')
  let seen: Record<string, unknown> | undefined
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) === 'https://github.com/login/oauth/access_token') {
      seen = JSON.parse(String(init?.body)) as Record<string, unknown>
      return Response.json({ access_token: 'token' })
    }
    return Response.json({ login: 'jounqin' })
  })
  const runtime = createWebAuthRuntime({
    github: {
      clientId: baseGithub.clientId,
      allowedUsers: baseGithub.allowedUsers,
      clientSecretPath: secretPath,
    },
  })
  const begin = runtime.begin(REDIRECT_URI)
  assert.deepEqual(await runtime.complete('code', begin.state), {
    login: 'jounqin',
    allowed: true,
  })
  assert.equal(seen?.['client_secret'], 'file-secret')
})

void test('webAuth operations report status and answer begin and callback through the broker', async t => {
  const fake = await host()
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) =>
    String(input) === 'https://github.com/login/oauth/access_token'
      ? Response.json({ access_token: 'token' })
      : Response.json({ login: 'JounQin' }),
  )
  const broker = await startBroker({
    socketPath: fake.socketPath,
    auditPath: fake.auditPath,
    logDir: fake.logDir,
    procDir: fake.procDir,
    webAuth: { github: baseGithub },
  })
  try {
    const status = await request(fake.socketPath, 'webAuth.status', {})
    assert.equal(status.ok, true, JSON.stringify(status.error))
    assert.deepEqual(status.data, { enabled: true })

    const begin = await request(fake.socketPath, 'webAuth.begin', { redirectUri: REDIRECT_URI })
    assert.equal(begin.ok, true, JSON.stringify(begin.error))
    const beginData = begin.data as { url: string; state: string }
    assert.ok(beginData.url.startsWith('https://github.com/login/oauth/authorize?'))
    assert.equal(new URL(beginData.url).searchParams.get('redirect_uri'), REDIRECT_URI)
    assert.ok(beginData.state.length > 10)

    const callback = await request(fake.socketPath, 'webAuth.callback', {
      code: 'code-1',
      state: beginData.state,
    })
    assert.equal(callback.ok, true, JSON.stringify(callback.error))
    assert.deepEqual(callback.data, { login: 'JounQin', allowed: true })

    const replay = await request(fake.socketPath, 'webAuth.callback', {
      code: 'code-1',
      state: beginData.state,
    })
    assert.equal(replay.ok, false)
    assert.equal(replay.error?.code, 'bad-argument')

    const badArgs = await request(fake.socketPath, 'webAuth.callback', { code: 'code-1' })
    assert.equal(badArgs.ok, false)
    assert.equal(badArgs.error?.code, 'bad-argument')

    const missingRedirect = await request(fake.socketPath, 'webAuth.begin', {})
    assert.equal(missingRedirect.ok, false)
    assert.equal(missingRedirect.error?.code, 'bad-argument')
    const badRedirect = await request(fake.socketPath, 'webAuth.begin', {
      redirectUri: 'http://nas.example.test/auth/github/callback',
    })
    assert.equal(badRedirect.ok, false)
    assert.equal(badRedirect.error?.code, 'bad-argument')

    const audit = await readFile(fake.auditPath, 'utf8')
    assert.match(audit, /"op":"webAuth\.callback"/u)
    assert.doesNotMatch(audit, /code-1/u)
    assert.doesNotMatch(audit, new RegExp(beginData.state, 'u'))
  } finally {
    await broker.close()
  }
})

void test('invalid webAuth callbacks do not spend the callback rate limit', async t => {
  const fake = await host()
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) =>
    String(input) === 'https://github.com/login/oauth/access_token'
      ? Response.json({ access_token: 'token' })
      : Response.json({ login: 'JounQin' }),
  )
  const broker = await startBroker({
    socketPath: fake.socketPath,
    auditPath: fake.auditPath,
    logDir: fake.logDir,
    procDir: fake.procDir,
    webAuth: { github: baseGithub },
    rateLimitPerMinute: 2,
  })
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const rejected = await request(fake.socketPath, 'webAuth.callback', {
        code: 'code-unknown',
        state: 'unknown-state',
      })
      assert.equal(rejected.ok, false)
      assert.equal(rejected.error?.code, 'bad-argument')
    }
    for (const args of [
      {},
      { code: '', state: '' },
      { code: 'code-1' },
      { state: 'unknown-state' },
      { code: 'code-1', state: 'unknown-state', extra: true },
    ]) {
      const rejected = await request(fake.socketPath, 'webAuth.callback', args)
      assert.equal(rejected.ok, false)
      assert.equal(rejected.error?.code, 'bad-argument')
    }
    const begin = await request(fake.socketPath, 'webAuth.begin', { redirectUri: REDIRECT_URI })
    assert.equal(begin.ok, true, JSON.stringify(begin.error))
    const beginData = begin.data as { state: string }
    const callback = await request(fake.socketPath, 'webAuth.callback', {
      code: 'code-1',
      state: beginData.state,
    })
    assert.equal(callback.ok, true, JSON.stringify(callback.error))
    assert.deepEqual(callback.data, { login: 'JounQin', allowed: true })
  } finally {
    await broker.close()
  }
})

void test('webAuth operations are hidden and status is disabled without host config', async () => {
  const fake = await host()
  const broker = await startBroker({
    socketPath: fake.socketPath,
    auditPath: fake.auditPath,
    logDir: fake.logDir,
    procDir: fake.procDir,
  })
  try {
    const status = await request(fake.socketPath, 'webAuth.status', {})
    assert.equal(status.ok, true, JSON.stringify(status.error))
    assert.deepEqual(status.data, { enabled: false })
    const begin = await request(fake.socketPath, 'webAuth.begin', { redirectUri: REDIRECT_URI })
    assert.equal(begin.ok, false)
    assert.equal(begin.error?.code, 'unknown-op')
  } finally {
    await broker.close()
  }
})
