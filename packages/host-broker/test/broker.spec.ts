import { strict as assert } from 'node:assert'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmod,
  lstat,
  mkdtemp,
  mkdir,
  realpath,
  symlink,
  readFile,
  readdir,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'

import {
  capOutput,
  createLineReader,
  BUILD_CEILING_MS,
  BUILD_MARGIN_MS,
  BUILD_TIMEOUT_MS,
  DEFAULT_PROC_LINES,
  editHostConfigGcbSocket,
  legacySourcePinStateForTest,
  MAX_ERROR_CHARS,
  MAX_LINE_BYTES,
  MAX_PATTERN_CHARS,
  MAX_PROC_LINES,
  MAX_OUTPUT_BYTES,
  parseRequest,
  parseHostConfig,
  previewPinHasSourceForTest,
  RateLimiter,
  startBroker,
  TAIL_WINDOW_BYTES,
  type BrokerResponse,
  type RunningBroker,
  writeHostFileAtomic,
} from '@idsh/host-broker'

// The bounds these tests assert against; named here because the broker keeps them internal.
const ALIGN = 32
const COMMIT_CHARS = 40
const PREVIEW_TTL_MS = 600_000
/** Long enough for the deferred work of one operation to land. */
const FLUSH_MS = 700
/** The probe's bound, and the bound of each local query, as `gcb.update` declares them. */
const GCB_PROBE_MS = 60_000
/** The staging probes' own bound. */
const GCB_STAGE_QUERY_MS = 60_000
/** Three probes: mount, version, image id. */
const GCB_STAGE_QUERIES = 3
/** The bounded fetch and checkout, both part of the declared budget. */
const GCB_PULL_MS = 60_000
/** How often the host-half wait looks again; the barrier test relies on it. */
const GCB_POLL_MS = 2_000
/** A FIFO log must be refused immediately, not through the five-second backstop. */
const FIFO_REFUSAL_MS = 3_000
/** How long the barrier test waits for the stand-in supervisor to publish its replacement. */
const REPLACEMENT_WAIT_MS = 5_000
const GCB_HOST_WAIT_MS = 300_000
/** The git reads around the pull (status, ssh config, commit), budgeted at the query deadline each. */
const GCB_PRELUDE_STEPS = 3
const GCB_QUERY_MS = 10_000
/** The queries gcb.update runs: services, images, replicas, ps and inspect. */
const GCB_QUERY_COUNT = 8
/** How long the test gives the deploy lock to free before it gives up: patience, not a duration. */
const LOCK_WAIT_MS = 5_000
/** The interval between two attempts while waiting for the lock. */
const POLL_MS = 100
const ODD_BYTES = 33
const FIXED_NOW = 1_700_000_000_000

/**
 * Poll until `attempt` agrees, up to `deadlineMs`. The deploy lock frees when the deferred work
 * finishes, which is behaviour, so the test waits for it instead of sleeping past a guess.
 */
async function waitFor(attempt: () => Promise<boolean>, deadlineMs = LOCK_WAIT_MS): Promise<void> {
  const started = Date.now()
  for (;;) {
    if (await attempt()) {
      return
    }
    if (Date.now() - started > deadlineMs) {
      throw new Error('the condition did not hold in time')
    }
    await new Promise(resolve => setTimeout(resolve, POLL_MS))
  }
}

// oxlint-disable-next-line no-magic-numbers -- a sha256 is 64 hex characters
const ROLLBACK_TARGET = 'sha256:' + 'a'.repeat(64)

/** A commit id is 40 hex characters; a sha256 digest is 64. */
const SHA_LENGTH = 40
const DIGEST_LENGTH = 64

/** The image a recreate finds running in the tests below; it is its own rollback target. */
const RUNNING_IMAGE = `sha256:${'e'.repeat(DIGEST_LENGTH)}`

const roots: string[] = []

after(async () => {
  await Promise.all(roots.map(root => rm(root, { recursive: true, force: true }).catch(() => null)))
})

const SMALL_LINE_LIMIT = 10
const LONG_ROW_CHARS = 40_000
const OUTPUT_CAP_BYTES = MAX_OUTPUT_BYTES
const NEAR_CAP_PREFIX_LENGTH = OUTPUT_CAP_BYTES - 3
const SPLIT_CHAR_PREFIX_LENGTH = OUTPUT_CAP_BYTES - 1
const MODE_MASK = 0o777
const FILE_MODE = 0o600
const SOCKET_MODE = 0o600
const DIRECTORY_MODE = 0o700
const GROUP_WRITABLE_DIRECTORY_MODE = 0o775
const STICKY_GROUP_WRITABLE_DIRECTORY_MODE = 0o1775
const WORLD_WRITABLE_DIRECTORY_MODE = 0o777
const LARGE_FILE_BYTES = 70_000
const ASCII_A = 0x61
const ASCII_B = 0x62
const INVALID_UTF8_BYTE = 0xff
const BOM_TEXT = '\uFEFFAB'

interface FakeHost {
  root: string
  logDir: string
  procDir: string
  socketPath: string
  auditPath: string
}

/**
 * A throwaway host: a log directory, a proc directory, a socket and an audit log.
 *
 * @returns The paths the broker is started with.
 */
async function fakeHost(): Promise<FakeHost> {
  const root = await mkdtemp(path.join(tmpdir(), 'idsh-host-'))
  roots.push(root)
  const logDir = path.join(root, 'log')
  const procDir = path.join(root, 'proc')
  await mkdir(logDir)
  await mkdir(procDir)
  await writeFile(
    path.join(logDir, 'messages'),
    ['boot ok', 'error: disk 1 failed', 'warn: smart pending', 'error: retry failed'].join('\n'),
  )
  await writeFile(
    path.join(procDir, 'mdstat'),
    'Personalities : [raid1]\nmd0 : active raid1 sda1[0]\n',
  )
  return {
    root,
    logDir,
    procDir,
    socketPath: path.join(root, 'sock', 'host.sock'),
    auditPath: path.join(root, 'audit.jsonl'),
  }
}

function pendingRollbackPath(host: FakeHost): string {
  return path.join(host.root, 'rollback-pending')
}

interface Client {
  request(message: {
    id?: string
    op: string
    args?: Record<string, unknown>
  }): Promise<BrokerResponse>
  close(): void
}

/**
 * A line-oriented client: send one request, await the next response.
 *
 * @param socketPath The broker's socket.
 * @returns The client.
 */
function client(socketPath: string): Client {
  const socket = net.connect(socketPath)
  let buffer = ''
  let waiting: ((response: BrokerResponse) => void) | undefined
  const ready = new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve())
    socket.once('error', reject)
  })
  socket.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8')
    let newline: number
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line.trim() === '') {
        continue
      }
      const resolve = waiting
      waiting = undefined
      resolve?.(JSON.parse(line) as BrokerResponse)
    }
  })
  return {
    async request(message) {
      await ready
      return new Promise<BrokerResponse>(resolve => {
        waiting = resolve
        socket.write(`${JSON.stringify(message)}\n`)
      })
    },
    close() {
      socket.destroy()
    },
  }
}

void test('parseRequest accepts the shape it documents', () => {
  assert.deepEqual(parseRequest('{"op":"proc.read","args":{"file":"mdstat"}}'), {
    op: 'proc.read',
    args: { file: 'mdstat' },
  })
  assert.deepEqual(parseRequest('{"id":"1","op":"x","args":{}}'), {
    id: '1',
    op: 'x',
    args: {},
  })
  // args is optional, and defaults to an empty object rather than undefined.
  assert.deepEqual(parseRequest('{"op":"x"}'), { op: 'x', args: {} })
})

void test('parseRequest refuses what it cannot interpret', () => {
  const cases = [
    'not json',
    '[]',
    'null',
    '{}',
    '{"op":""}',
    '{"op":"x","args":[]}',
    '{"op":"x","id":2}',
  ]
  for (const line of cases) {
    assert.throws(() => parseRequest(line), Error, line)
  }
})

void test('the line reader splits, skips blank lines and reports an overrun', () => {
  const lines: string[] = []
  const overflow: Array<true> = []
  const read = createLineReader({
    onLine: line => {
      lines.push(line)
    },
    onOverflow: () => overflow.push(true),
    maxBytes: SMALL_LINE_LIMIT,
  })
  read('{"a":1}\n{"b"')
  read(':2}\n\n')
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}'])
  assert.deepEqual(overflow, [])
  read('x'.repeat(SMALL_LINE_LIMIT + 1))
  assert.deepEqual(overflow, [true])
  // The stream has lost its framing: nothing after the overflow is delivered.
  read('{"c":3}\n')
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}'])
})

void test('a terminated line over the ceiling is dropped too', () => {
  const lines: string[] = []
  const overflow: Array<true> = []
  const read = createLineReader({
    onLine: line => {
      lines.push(line)
    },
    onOverflow: () => overflow.push(true),
    maxBytes: SMALL_LINE_LIMIT,
  })
  read(`${'x'.repeat(SMALL_LINE_LIMIT + 1)}\n`)
  assert.deepEqual(lines, [])
  assert.deepEqual(overflow, [true])
})

void test('capOutput trims to the ceiling on a line boundary', () => {
  const short = 'one\ntwo\n'
  assert.deepEqual(capOutput(short), { text: short, truncated: false })

  const long = `${'x'.repeat(LONG_ROW_CHARS)}\n${'y'.repeat(LONG_ROW_CHARS)}\n`
  const capped = capOutput(long)
  assert.equal(capped.truncated, true)
  assert.ok(Buffer.byteLength(capped.text) <= OUTPUT_CAP_BYTES)
  assert.ok(!capped.text.endsWith('\n'))
})

void test('run answers the policy verdict, and refuses what the declaration does not allow', async () => {
  const host = await fakeHost()
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
  })
  const connection = client(host.socketPath)
  try {
    const verdict = await connection.request({
      op: 'run',
      args: { argv: ['ping', '-c', '3', '1.1.1.1'], dryRun: true },
    })
    assert.equal(verdict.ok, true, JSON.stringify(verdict.error))
    assert.equal(
      verdict.result,
      'would run: ping -c 3 1.1.1.1\nnothing was executed; dryRun answered the policy verdict only',
    )

    for (const argv of [
      // A flag before the object, which is the form iproute2 documents.
      ['ip', '-4', 'addr'],
      ['ip', 'addr'],
      // A +flag is a flag: dig's only spelling.
      ['dig', '+short', 'example.com'],
      // A compressed IPv6 literal starts with a colon and is still a host.
      ['ping', '::1'],
      ['ping', 'fe80::1'],
      // A link-local literal carries its zone.
      ['ping', 'fe80::1%eth0'],
      // dig without a target is a valid default query, so it stays optional.
      ['dig'],
    ] as const) {
      const accepted = await connection.request({ op: 'run', args: { argv, dryRun: true } })
      assert.equal(accepted.ok, true, `${argv.join(' ')}: ${JSON.stringify(accepted.error)}`)
    }

    for (const argv of [
      // Not declared, so not a program this broker starts.
      ['rm', '-rf', '/'],
      // A declared binary with a subcommand it does not have.
      ['ip', 'link', 'set', 'eth0', 'down'],
      // A flag that is not in the declaration.
      ['df', '-h;rm'],
      // The declared spelling, not a second one: `--h` was never in the table.
      ['df', '--h'],
      // A colon run names no host.
      ['ping', ':::'],
      // A probe needs something to probe.
      ['ping'],
      ['traceroute'],
      ['ping', '-c', '3'],
      // A value flag without its value.
      ['ping', '-c'],
      // More positionals than the declaration allows.
      ['ping', '1.1.1.1', '8.8.8.8'],
      // A positional that could be read as a flag.
      ['ping', '--help'],
      // Prototype names are not declarations, in the binary table or the flag table.
      ['constructor'],
      ['toString'],
      ['__proto__'],
      ['ping', '--toString', '1.1.1.1'],
      ['df', '-toString'],
      // A flag the binary declares, on a binary that does not.
      ['dig', '-4', 'example.com'],
      // The plus form only in the plus spelling: dig rejects `-+short` itself.
      ['dig', '-+short', 'example.com'],
    ] as const) {
      const refused = await connection.request({ op: 'run', args: { argv } })
      assert.equal(refused.ok, false, argv.join(' '))
      assert.equal(refused.error?.code, 'bad-argument', argv.join(' '))
    }

    const wrongType = await connection.request({
      op: 'run',
      args: { argv: ['df', '-h'], dryRun: 'yes' },
    })
    assert.equal(wrongType.ok, false)
    assert.equal(wrongType.error?.code, 'bad-argument')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('run uses the configured path where a source already owns the binary', async () => {
  const host = await fakeHost()
  // The fake programs answer their own argv, so the assertion proves which path ran — `ip addr` is
  // `addr` only if the broker spawned the configured one.
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    ipPath: '/bin/echo',
    ssPath: '/bin/echo',
  })
  const connection = client(host.socketPath)
  try {
    for (const [argv, expected] of [
      [['ip', 'addr'], 'addr'],
      [['ip', '-4', 'route'], '-4 route'],
      [['ss', '-t'], '-t'],
    ] as const) {
      const answer = await connection.request({ op: 'run', args: { argv } })
      assert.equal(answer.ok, true, JSON.stringify(answer.error))
      assert.equal((answer.result ?? '').trim(), expected, argv.join(' '))
    }
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('run looks for a declared binary outside an inherited PATH', async () => {
  const host = await fakeHost()
  // A `df` first on the inherited PATH answers `HIJACKED`; the fixed list is what keeps it from
  // being the one that runs. The process environment is the seam because the broker spawns its
  // children from it.
  const fakeDir = path.join(host.root, 'bin')
  await mkdir(fakeDir, { recursive: true })
  await writeFile(path.join(fakeDir, 'df'), '#!/bin/sh\necho HIJACKED\n', { mode: 0o755 })
  const original = process.env.PATH
  process.env.PATH = `${fakeDir}:${original ?? ''}`
  let broker: RunningBroker | undefined
  try {
    broker = await startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
    })
    const connection = client(host.socketPath)
    try {
      const answer = await connection.request({ op: 'run', args: { argv: ['df', '-h'] } })
      assert.equal(answer.ok, true, JSON.stringify(answer.error))
      assert.doesNotMatch(answer.result ?? '', /HIJACKED/u)
    } finally {
      connection.close()
    }
  } finally {
    process.env.PATH = original
    await broker?.close()
  }
})

void test('run executes a declared binary and answers its output', async () => {
  const host = await fakeHost()
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'run', args: { argv: ['df', '-h'] } })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.notEqual((answer.result ?? '').trim(), '')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('the rate limiter opens a window per key and refills', () => {
  const limiter = new RateLimiter(2, 1000)
  assert.equal(limiter.take('a', 0), true)
  assert.equal(limiter.take('a', 1), true)
  assert.equal(limiter.take('a', 2), false)
  assert.equal(limiter.take('b', 2), true)
  assert.equal(limiter.take('a', 1000), true)
})

interface DescribedOp {
  name: string
  summary: string
  input: { required?: string[] }
  confirm?: boolean
  preview?: string
  timeoutMs?: number
}

interface DescribedTable {
  protocol: number
  version: string
  ops: DescribedOp[]
}

/** The table inside an `ops.describe` answer, with the protocol it was built for. */
function describedTable(result: string | undefined): DescribedTable {
  return JSON.parse(result ?? '{}') as DescribedTable
}

interface AuditEntry {
  op: string
  ok: boolean
  error?: string
}

void test('the broker answers, audits, and keeps its socket private', async () => {
  const host = await fakeHost()
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
  })
  const socketStats = await stat(host.socketPath)
  const directoryStats = await stat(path.join(host.root, 'sock'))
  assert.equal(socketStats.mode & MODE_MASK, SOCKET_MODE)
  assert.equal(directoryStats.mode & MODE_MASK, DIRECTORY_MODE)

  const connection = client(host.socketPath)
  try {
    const tail = await connection.request({
      id: 'a',
      op: 'log.tail',
      args: { file: 'messages', lines: 2, pattern: 'error' },
    })
    assert.equal(tail.id, 'a')
    assert.equal(tail.ok, true)
    assert.equal(tail.result, 'error: disk 1 failed\nerror: retry failed')

    const proc = await connection.request({
      op: 'proc.read',
      args: { file: 'mdstat' },
    })
    assert.match(proc.result ?? '', /raid1/)

    const described = await connection.request({
      op: 'ops.describe',
      args: { protocol: 1 },
    })
    const ops = describedTable(described.result).ops
    assert.deepEqual(
      ops.map(op => op.name),
      [
        'log.tail',
        'proc.read',
        'deploy.status',
        'deploy.log',
        'deploy.versions',
        'deploy.source',
        'deploy.image',
        'deploy.build',
        'deploy.main',
        'deploy.rollback',
        'deploy.recreate',
        'net.status',
        'net.sockets',
        'broker.status',
        'broker.update',
        'proc.list',
        'service.status',
        'docker.ps',
        'docker.inspect',
        'docker.logs',
        'container.file',
        'run',
        'disk.usage',
      ],
    )
    // The plugin refuses an operation without a summary, so a describeTable that dropped it would
    // stay green on names alone while every tool vanished.
    for (const op of ops) {
      assert.equal(typeof op.summary, 'string')
      assert.notEqual(op.summary.trim(), '')
    }
    const table = describedTable(described.result)
    // The answer says which protocol it is shaped for, and which broker produced it: that is what a
    // client compares with its own build.
    assert.equal(table.protocol, 1)
    const ownVersion = (
      JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
        version: string
      }
    ).version
    assert.equal(table.version, ownVersion)
    const describedTail = ops.find(op => op.name === 'log.tail')
    assert.equal(describedTail?.input.required?.[0], 'file')
    // The build operations name the read-only one that resolves them, so the person is asked about
    // the source rather than the request.
    for (const name of ['deploy.build', 'deploy.main']) {
      assert.equal(ops.find(op => op.name === name)?.preview, 'deploy.source')
    }
    for (const name of ['deploy.recreate', 'deploy.rollback']) {
      assert.equal(ops.find(op => op.name === name)?.preview, 'deploy.image')
    }

    const unknown = await connection.request({
      id: 'b',
      op: 'nope',
      args: {},
    })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.error?.code, 'unknown-op')
    // A refusal is matchable to its request too.
    assert.equal(unknown.id, 'b')

    const badArg = await connection.request({
      op: 'log.tail',
      args: { file: '../etc/passwd' },
    })
    assert.equal(badArg.ok, false)
    assert.equal(badArg.error?.code, 'bad-argument')
  } finally {
    connection.close()
    await broker.close()
  }

  const auditText = await readFile(host.auditPath, 'utf8')
  const audit = auditText
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as AuditEntry)
  assert.equal(audit.length, 5)
  assert.deepEqual(
    audit.map(entry => entry.op),
    ['log.tail', 'proc.read', 'ops.describe', 'nope', 'log.tail'],
  )
  assert.equal(audit[0].ok, true)
  assert.equal(audit[3].error, 'unknown-op')
  // The refused request is recorded too, and never as a success.
  assert.equal(audit[4].ok, false)
})

void test('a live socket is not taken over, and a non-socket path is refused', async () => {
  const host = await fakeHost()
  const first = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
  })
  await assert.rejects(
    startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
    }),
    /already listening/u,
  )
  // The failed start must not unlink the socket the serving broker owns.
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'broker.status', args: {} })
    assert.equal(answer.ok, true)
  } finally {
    connection.close()
  }
  await first.close()

  // A path that is not a socket is never replaced: another program's file is not ours to unlink.
  await writeFile(host.socketPath, '')
  await assert.rejects(
    startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
    }),
    /is not a socket/u,
  )
})

void test('a stale socket, left by a killed broker, is replaced', async () => {
  const host = await fakeHost()
  await mkdir(path.join(host.root, 'sock'))
  // Node unlinks its own socket on a clean close; only a killed process leaves one behind.
  const child = spawn(
    process.execPath,
    [
      '-e',
      `require('node:net').createServer().listen(${JSON.stringify(host.socketPath)}, () => process.stdout.write('ready'))`,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'] },
  )
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.once('data', () => resolve())
      child.once('error', reject)
      child.once('exit', code =>
        reject(new Error(`the socket holder exited early (${String(code)})`)),
      )
    })
  } finally {
    child.kill('SIGKILL')
    await new Promise<void>(resolve => child.once('exit', () => resolve()))
  }
  const stale = await stat(host.socketPath)
  assert.equal(stale.isSocket(), true)

  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
  })
  const connection = client(host.socketPath)
  const answer = await connection.request({
    op: 'proc.read',
    args: { file: 'mdstat' },
  })
  assert.equal(answer.ok, true)
  connection.close()
  await broker.close()
})

void test('capOutput never splits a character or passes its ceiling', () => {
  const text = `${'a'.repeat(OUTPUT_CAP_BYTES - 1)}😀${'b'.repeat(10)}`
  const capped = capOutput(text)
  assert.equal(capped.truncated, true)
  assert.ok(Buffer.byteLength(capped.text) <= OUTPUT_CAP_BYTES)
  assert.ok(!capped.text.includes('\uFFFD'))
})

/** A log big enough to exercise the tail window; each row is exactly `rowLength` bytes. */
function bigLog(rowCount: number, head: string, rowLength = 32): { content: string; last: string } {
  const row = (index: number) =>
    `R${String(index).padStart(7, '0')}-${'x'.repeat(rowLength - 10)}\n`
  const content = head + Array.from({ length: rowCount }, (_, i) => row(i)).join('')
  return { content, last: row(rowCount - 1).trimEnd() }
}

void test('log.tail keeps the first whole row when the window starts on a boundary', async () => {
  const host = await fakeHost()
  const { content } = bigLog(
    // oxlint-disable-next-line no-magic-numbers -- a log larger than the tail window
    9000,
    '',
  )
  // The window starts at row 808. Only that row matches the pattern, so it is exactly the row the
  // off-by-one used to drop — a test that read the last rows would pass either way.
  assert.equal(content.length % ALIGN, 0)
  assert.equal((content.length - TAIL_WINDOW_BYTES) % ALIGN, 0)
  await writeFile(path.join(host.logDir, 'syslog'), content)

  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({
      op: 'log.tail',
      args: { file: 'syslog', lines: 2, pattern: 'R0000808-' },
    })
    assert.match(answer.result ?? '', /^R0000808-/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('log.tail drops the partial first row when the window starts inside one', async () => {
  const host = await fakeHost()
  // 33-byte rows put the window start inside a row rather than on one of its boundaries.
  const { content, last } = bigLog(
    // oxlint-disable-next-line no-magic-numbers -- a shorter log than the tail window
    8000,
    '',
    ODD_BYTES,
  )
  assert.notEqual((content.length - TAIL_WINDOW_BYTES) % ODD_BYTES, 0)
  await writeFile(path.join(host.logDir, 'syslog'), content)

  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({
      op: 'log.tail',
      args: { file: 'syslog', lines: 3 },
    })
    const rows = (answer.result ?? '').split('\n')
    assert.equal(rows.length, 3)
    assert.equal(rows[2], last)
    // No row may be a partial one: every returned row is whole.
    for (const row of rows) {
      assert.match(row, /^R\d{7}-x+$/u)
    }
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a request whose audit cannot be written answers internal', async () => {
  const host = await fakeHost()
  // The directory itself as the log: appendFile answers EISDIR for every uid, unlike a 0500
  // directory, which root can still write into.
  const locked = path.join(host.root, 'locked')
  await mkdir(locked)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: locked,
    logDir: host.logDir,
    procDir: host.procDir,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({
      op: 'proc.read',
      args: { file: 'mdstat' },
    })
    assert.equal(answer.ok, false)
    assert.equal(answer.error?.code, 'internal')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a build whose audit cannot be written reports the tag state', async () => {
  const host = await fakeHost()
  const locked = path.join(host.root, 'locked')
  await mkdir(locked)
  const gitLog = path.join(host.root, 'git.log')
  const dockerLog = path.join(host.root, 'docker.log')
  const gitPath = path.join(host.root, 'git')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    gitPath,
    `#!/bin/sh
echo "$*" >> '${gitLog}'
case "$*" in
  *"ls-remote origin refs/heads/*"*)
    printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\n'
    printf 'bbbbbbbb22222222222222222222222222222222 refs/heads/feat\\n'
    ;;
  *"ls-remote origin refs/pull/7/head"*)
    printf 'bbbbbbbb22222222222222222222222222222222 refs/pull/7/head\\n'
    ;;
  *" clone "*)
    for last; do :; done
    mkdir -p "$last"
    ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
echo "$*" >> '${dockerLog}'
case "$*" in
  *"--type image"*) printf '["devockr/idsh:dev@sha256:abc"]\\n' ;;
  *inspect*) echo 'sha256:built-dev' ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: locked,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.build', args: { pr: 7 } })
    assert.equal(answer.ok, false)
    assert.equal(answer.error?.code, 'internal')
    const message = answer.error?.message ?? ''
    assert.match(message, /the audit log could not be written/u)
    assert.match(message, /devockr\/idsh:dev now names sha256:built-dev/u)
    assert.match(message, /the build tag was left in place/u)
    const docker = await readFile(dockerLog, 'utf8')
    assert.match(docker, /build --tag devockr\/idsh:dev/u)
    assert.doesNotMatch(docker, /^tag /mu)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a failed build keeps its tag state when the audit write also fails', async () => {
  const host = await fakeHost()
  const locked = path.join(host.root, 'locked')
  await mkdir(locked)
  const gitPath = path.join(host.root, 'git')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"ls-remote origin refs/heads/*"*)
    printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\n'
    printf 'bbbbbbbb22222222222222222222222222222222 refs/heads/feat\\n'
    ;;
  *"ls-remote origin refs/pull/7/head"*)
    printf 'bbbbbbbb22222222222222222222222222222222 refs/pull/7/head\\n'
    ;;
  *" clone "*)
    for last; do :; done
    mkdir -p "$last"
    ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$1" in
  image)
    case "$*" in
      *"{{.Id}}"*) echo 'sha256:moved-dev' ;;
    esac
    ;;
  inspect)
    case "$*" in
      *"{{json .RepoDigests}}"*) echo '[]' ;;
      *) echo 'sha256:running' ;;
    esac
    ;;
  build)
    printf 'boom after tag\\n' >&2
    exit 1
    ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: locked,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.build', args: { pr: 7 } })
    assert.equal(answer.ok, false)
    const message = answer.error?.message ?? ''
    assert.match(message, /boom after tag/u)
    assert.match(message, /devockr\/idsh:dev now names sha256:moved-dev/u)
    assert.match(message, /the audit log could not be written/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('an over-long line is answered before the connection closes', async () => {
  const host = await fakeHost()
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
  })
  const socket = net.connect(host.socketPath)
  const closed = new Promise<void>(resolve => socket.once('close', () => resolve()))
  const answer = await new Promise<BrokerResponse>((resolve, reject) => {
    let buffer = ''
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline !== -1) {
        resolve(JSON.parse(buffer.slice(0, newline)) as BrokerResponse)
      }
    })
    socket.once('error', reject)
    socket.once('connect', () => {
      // Both in one write: the answer must be flushed before the server closes.
      socket.write(
        `${'x'.repeat(MAX_LINE_BYTES + 1)}\n{"op":"proc.read","args":{"file":"mdstat"}}\n`,
      )
    })
  })
  assert.equal(answer.error?.code, 'line-too-long')
  await closed
  // The refusal that never reaches `answer` is still audited.
  const auditText = await readFile(host.auditPath, 'utf8')
  const audit = auditText
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as AuditEntry)
  assert.equal(audit.length, 1)
  assert.equal(audit[0].op, '?')
  assert.equal(audit[0].error, 'line-too-long')
  await broker.close()
})

void test('an existing audit file is narrowed to 0600', async () => {
  const host = await fakeHost()
  await writeFile(host.auditPath, '')
  await chmod(
    host.auditPath,
    // oxlint-disable-next-line no-magic-numbers -- a readable file mode
    0o644,
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({
      op: 'proc.read',
      args: { file: 'mdstat' },
    })
    assert.equal(answer.ok, true)
  } finally {
    connection.close()
    await broker.close()
  }
  const stats = await stat(host.auditPath)
  assert.equal(
    stats.mode & MODE_MASK,
    // oxlint-disable-next-line no-magic-numbers -- an owner-only file mode
    0o600,
  )
})

void test('an exec timeout past the timer ceiling is clamped where it is used', async () => {
  const host = await fakeHost()
  const warnings: string[] = []
  const onWarning = (warning: Error) => warnings.push(warning.name)
  process.on('warning', onWarning)
  try {
    const broker = await startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
      execTimeoutMs: 3_000_000_000,
    })
    const connection = client(host.socketPath)
    try {
      const answer = await connection.request({ op: 'disk.usage', args: {} })
      assert.equal(answer.ok, true)
    } finally {
      connection.close()
      await broker.close()
    }
    // Warnings are delivered on a later tick than the call that raised them.
    await new Promise(resolve => setImmediate(resolve))
  } finally {
    process.off('warning', onWarning)
  }
  assert.ok(!warnings.includes('TimeoutOverflowWarning'))
})

void test('deploy.status and deploy.log drive the docker client', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(dockerPath, '#!/bin/sh\nprintf "%s\\n" "$*"\n', {
    mode: 0o755,
  })
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    container: 'web',
    dockerPath,
  })
  const connection = client(host.socketPath)
  try {
    const status = await connection.request({ op: 'deploy.status', args: {} })
    assert.equal(status.ok, true)
    assert.match(status.result ?? '', /^inspect --type container --format .*web$/mu)
    assert.match(status.result ?? '', /\{\{\.Config\.Image\}\}/u)
    assert.match(status.result ?? '', /container=\{\{\.Id\}\}/u)
    assert.match(status.result ?? '', /index \.State "Health"/u)
    assert.match(status.result ?? '', /\{\{\.State\.ExitCode\}\}/u)
    const tail = await connection.request({
      op: 'deploy.log',
      args: { lines: 3 },
    })
    assert.equal(tail.result, 'logs --tail 3 web\n')
    const bad = await connection.request({
      op: 'deploy.log',
      args: { lines: 0 },
    })
    assert.equal(bad.error?.code, 'bad-argument')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.versions reads the state and the versions inside the container', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      'case "$*" in',
      '  "inspect --type container --format {{.Id}} web") echo "WARNING: id read" >&2; echo abc ;;',
      '  "exec abc dsh --version") echo "WARNING: platform mismatch" >&2; echo 0.2.1-rc.5 ;;',
      '  "exec abc gcb --version") echo 0.4.0 ;;',
      '  *) printf "%s\n" "$*" ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  await mkdir(path.join(host.root, 'app', 'packages', 'host'), { recursive: true })
  await writeFile(
    path.join(host.root, 'app', 'packages', 'host', 'package.json'),
    JSON.stringify({ version: '0.9.0' }),
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    container: 'web',
    dockerPath,
    gcbDeployDir: host.root,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.versions', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(
      answer.result ?? '',
      /^web: inspect --type container --format .*image-id=\{\{\.Image\}\}.* abc$/mu,
    )
    assert.match(answer.result ?? '', /^dsh: 0\.2\.1-rc\.5$/mu)
    // stdout only: a warning on stderr is not part of the parsed value.
    assert.doesNotMatch(answer.result ?? '', /WARNING/u)
    assert.match(answer.result ?? '', /^gcb: 0\.4\.0$/mu)
    assert.match(answer.result ?? '', /^gcb-staged: 0\.9\.0$/mu)
    // No argument is accepted; a missing binary is covered by the test below.
    const args = await connection.request({ op: 'deploy.versions', args: { container: 'x' } })
    assert.equal(args.error?.code, 'bad-argument')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.versions names an unavailable probe and still answers', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      'case "$*" in',
      '  "inspect --type container --format {{.Id}} web") echo "WARNING: id read" >&2; echo abc ;;',
      '  "exec abc dsh --version") echo 0.2.1-rc.5 ;;',
      '  "exec abc gcb --version") printf "no such file\nthe cause is here\n" >&2; exit 7 ;;',
      '  *) printf "%s\n" "$*" ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    container: 'web',
    dockerPath,
    gcbDeployDir: host.root,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.versions', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.doesNotMatch(answer.result ?? '', /^gcb-staged:/mu)
    assert.match(answer.result ?? '', /^dsh: 0\.2\.1-rc\.5$/mu)
    // The cause is the last line of the failure, as runFixed keeps it for docker.
    assert.match(answer.result ?? '', /^gcb: unavailable — the cause is here$/mu)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a request is refused, not hung, when the audit file is a FIFO', async () => {
  const host = await fakeHost()
  execFileSync('mkfifo', [host.auditPath])
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
  })
  const connection = client(host.socketPath)
  try {
    const started = Date.now()
    const answer = await connection.request({ op: 'broker.status', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /audit log could not be written/u)
    assert.ok(Date.now() - started < FIFO_REFUSAL_MS)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('concurrent requests leave one whole audit line each', async () => {
  const host = await fakeHost()
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
  })
  const first = client(host.socketPath)
  const second = client(host.socketPath)
  try {
    const [one, two] = await Promise.all([
      first.request({ op: 'broker.status', args: {} }),
      second.request({ op: 'broker.status', args: {} }),
    ])
    assert.equal(one.ok, true)
    assert.equal(two.ok, true)
    const lines = (await readFile(host.auditPath, 'utf8')).split('\n').filter(line => line !== '')
    assert.equal(lines.length, 2)
    for (const line of lines) {
      assert.doesNotThrow(() => JSON.parse(line))
    }
  } finally {
    first.close()
    second.close()
    await broker.close()
  }
})

void test('a docker call that exceeds the deadline answers timeout', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(dockerPath, '#!/bin/sh\nsleep 5\n', { mode: 0o755 })
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    execTimeoutMs: 100,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.status', args: {} })
    assert.equal(answer.ok, false)
    assert.equal(answer.error?.code, 'timeout')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('docker streams merge in arrival order', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    "#!/bin/sh\nprintf '1 stdout\\n'\nprintf '2 stderr\\n' >&2\nprintf '3 stdout\\n'\nprintf '4 stderr\\n' >&2\n",
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.log', args: {} })
    const lines = answer.result ?? ''
    // Threads and pipes interleave nondeterministically, but each stream keeps its own order and
    // no line is welded to the next: the old concatenation lost both.
    assert.match(lines, /1 stdout[\s\S]*3 stdout/u)
    assert.match(lines, /2 stderr[\s\S]*4 stderr/u)
    assert.equal(lines.endsWith('\n'), true)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a program that exits non-zero carries its own message', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    "#!/bin/sh\nfor i in $(seq 1 40); do printf 'line %d: explaining the failure\\n' \"$i\"; done\nprintf 'FINAL: the actual cause\\n' >&2\nexit 1\n",
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.status', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /FINAL: the actual cause/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a log past the buffer ceiling keeps its newest lines', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    "#!/bin/sh\nhead -c 1200000 /dev/zero | tr '\\0' 'x'\nprintf '\\nEND\\n'\n",
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.log', args: {} })
    assert.equal(answer.ok, true)
    assert.equal(answer.truncated, true)
    assert.match(answer.result ?? '', /END\n?$/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a missing docker client names the failure', async () => {
  const host = await fakeHost()
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath: path.join(host.root, 'no-docker'),
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.status', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /ENOENT/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a container name that is not one is refused', async () => {
  const host = await fakeHost()
  await assert.rejects(
    startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      container: '-f',
    }),
    /container must be a docker container name/u,
  )
})

void test('capOutput keeps a tail of whole rows, never half a character', () => {
  const row = `${'x'.repeat(MAX_PATTERN_CHARS - 1)}😀\n`
  const text = row.repeat(500)
  const capped = capOutput(text, 'tail')
  assert.equal(capped.truncated, true)
  assert.ok(Buffer.byteLength(capped.text) <= OUTPUT_CAP_BYTES)
  assert.ok(!capped.text.includes('\uFFFD'))
  assert.ok(capped.text.endsWith(`${'x'.repeat(MAX_PATTERN_CHARS - 1)}😀\n`))
})

void test('capOutput backs off a cut that lands inside a character', () => {
  // 65 536 bytes back from the end falls on the emoji's third byte.
  const text = `${'x'.repeat(100)}😀${'x'.repeat(MAX_OUTPUT_BYTES - 2)}`
  const capped = capOutput(text, 'tail')
  assert.equal(capped.truncated, true)
  assert.ok(Buffer.byteLength(capped.text) <= OUTPUT_CAP_BYTES)
  assert.ok(!capped.text.includes('\uFFFD'))
  assert.equal(capped.text, 'x'.repeat(Buffer.byteLength(capped.text)))
})

void test('a window that starts on a surrogate half drops it, not the character', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const line = `${'x'.repeat(60)}😀${'y'.repeat(MAX_ERROR_CHARS - 1)}`
  await writeFile(dockerPath, `#!/bin/sh\nprintf '%s\\n' '${line}'\nexit 1\n`, {
    mode: 0o755,
  })
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.status', args: {} })
    assert.equal(answer.ok, false)
    assert.equal(answer.error?.message, 'y'.repeat(MAX_ERROR_CHARS - 1))
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a tail window that is one long line is not emptied', () => {
  const text = `${'x'.repeat(MAX_LINE_BYTES * 5)}\n`
  const capped = capOutput(text, 'tail')
  assert.equal(capped.truncated, true)
  assert.ok(capped.text.length > 0)
  assert.ok(Buffer.byteLength(capped.text) <= OUTPUT_CAP_BYTES)
})

void test('a timed-out program does not leave its child behind', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const pidFile = path.join(host.root, 'child.pid')
  await writeFile(dockerPath, `#!/bin/sh\nsleep 5 &\necho $! > '${pidFile}'\nwait\n`, {
    mode: 0o755,
  })
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    // Generous: the program must start and write its pid before the deadline.
    execTimeoutMs: 2000,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.status', args: {} })
    assert.equal(answer.error?.code, 'timeout')
    const pidText = await readFile(pidFile, 'utf8')
    const pid = Number(pidText.trim())
    assert.ok(Number.isInteger(pid) && pid > 0)
    // The group is killed before the answer; let the signal land.
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.throws(() => process.kill(pid, 0), /ESRCH/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a head op keeps the opening of a large program output', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    "#!/bin/sh\nprintf 'FIRST\\n'\nhead -c 1200000 /dev/zero | tr '\\0' 'x'\nprintf '\\n'\n",
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.status', args: {} })
    assert.equal(answer.ok, true)
    assert.equal(answer.truncated, true)
    // A head cap keeps whole lines: the first row survives, the huge second one does not.
    assert.equal(answer.result, 'FIRST')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.recreate runs compose in the checkout and is marked confirm', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    '#!/bin/sh\nprintf "cwd=%s\\nuid=%s\\ngid=%s\\nargs=%s\\n" "$PWD" "$(printenv UID)" "$(printenv GID)" "$*"\n',
    {
      mode: 0o755,
    },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const described = await connection.request({
      op: 'ops.describe',
      args: { protocol: 1 },
    })
    const ops = describedTable(described.result).ops
    const recreate = ops.find(op => op.name === 'deploy.recreate')
    assert.equal(recreate?.confirm, true)
    assert.equal(ops.find(op => op.name === 'deploy.rollback')?.confirm, true)
    const update = ops.find(op => op.name === 'broker.update')
    assert.ok(update !== undefined)
    assert.equal(update.confirm, true)
    assert.equal(update.timeoutMs, BUILD_TIMEOUT_MS)
    assert.ok(ops.some(op => op.name === 'broker.status'))

    const main = ops.find(op => op.name === 'deploy.main')
    assert.ok(main !== undefined)
    assert.equal(main.confirm, true)
    // The request bound is the ceiling a caller may raise a build to, not the build's default.
    assert.equal(main.timeoutMs, BUILD_CEILING_MS + BUILD_MARGIN_MS)

    const build = ops.find(op => op.name === 'deploy.build')
    assert.ok(build !== undefined)
    assert.equal(build.timeoutMs, BUILD_CEILING_MS + BUILD_MARGIN_MS)

    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true)
    assert.match(answer.result ?? '', /^recreate queued/u)
    // The acknowledgement is written before the deferred work runs: no log yet.
    const logPath = path.join(host.root, 'compose.log')
    await assert.rejects(readFile(logPath, 'utf8'))
    // Then the delayed launch happens, detached; poll rather than guess a delay.
    let log = ''
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100))
      log = await readFile(logPath, 'utf8').catch(() => '')
      if (log.includes('up -d --no-build')) {
        break
      }
    }
    assert.match(log, new RegExp(`cwd=${checkout}`, 'u'))
    assert.match(log, new RegExp(`uid=${String(process.getuid?.())}`, 'u'))
    assert.match(log, new RegExp(`gid=${String(process.getgid?.())}`, 'u'))
    assert.match(
      log,
      /args=compose -f docker-compose\.yml -f docker-compose\.dev\.yml up -d --no-build/u,
    )
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.image previews the current :dev and rollback images with provenance', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$*" in
  *"{{.Id}}"*)
    case "$*" in
      *"${ROLLBACK_TARGET}"*) echo 'sha256:rollback-image' ;;
      *) echo 'sha256:current-dev' ;;
    esac
    ;;
  *"{{json .Config.Labels}}"*)
    echo '{"idsh.source-sha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","idsh.main-sha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","idsh.root":"source"}'
    ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
  })
  const connection = client(host.socketPath)
  try {
    const recreate = await connection.request({
      op: 'deploy.image',
      args: { for: 'deploy.recreate' },
    })
    assert.equal(recreate.ok, true, JSON.stringify(recreate.error))
    assert.match(
      recreate.result ?? '',
      /devockr\/idsh:dev is sha256:current-dev; source b{40}; main a{40}; root source/u,
    )
    assert.equal(typeof (recreate.data as { previewId?: unknown }).previewId, 'string')

    const rollback = await connection.request({
      op: 'deploy.image',
      args: { for: 'deploy.rollback' },
    })
    assert.equal(rollback.ok, true, JSON.stringify(rollback.error))
    assert.match(
      rollback.result ?? '',
      new RegExp(
        `rollback target ${ROLLBACK_TARGET} is sha256:rollback-image; source b{40}; main a{40}; root source`,
        'u',
      ),
    )
    assert.equal(typeof (rollback.data as { previewId?: unknown }).previewId, 'string')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.image previews a recoverable pending rollback target', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const previous = `sha256:${'a'.repeat(DIGEST_LENGTH)}`
  const devBefore = `sha256:${'b'.repeat(DIGEST_LENGTH)}`
  const pending = path.join(host.root, 'rollback-pending')
  const record = `${JSON.stringify({ previous, devBefore, attempt: 'attempt-1' })}\n`
  await writeFile(pending, record)
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$*" in
  *"{{.Id}} devockr/idsh:dev"*) echo 'sha256:current-dev' ;;
  *"{{.Id}}"*) echo 'sha256:previous-target' ;;
  *"{{json .Config.Labels}}"*) echo '{"idsh.build-attempt":"attempt-1"}' ;;
esac
`,
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
  })
  const connection = client(host.socketPath)
  try {
    const preview = await connection.request({
      op: 'deploy.image',
      args: { for: 'deploy.rollback' },
    })
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    assert.match(
      preview.result ?? '',
      new RegExp(`rollback target ${previous} is sha256:previous-target`, 'u'),
    )
    // The preview resolves the recovery target without reconciling or clearing the journal.
    assert.equal(await readFile(pending, 'utf8'), record)
    assert.equal(await readFile(path.join(host.root, 'rollback'), 'utf8').catch(() => null), null)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.image previews a missing :dev image for recovery', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(dockerPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
  })
  const connection = client(host.socketPath)
  try {
    const preview = await connection.request({
      op: 'deploy.image',
      args: { for: 'deploy.recreate' },
    })
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    assert.match(preview.result ?? '', /devockr\/idsh:dev is missing/u)
    assert.equal(typeof (preview.data as { previewId?: unknown }).previewId, 'string')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.image and recreate distinguish inspection failure from a missing :dev', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const inspectFails = path.join(host.root, 'inspect-fails')
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$*" in
  *"{{.Id}}"*)
    if [ -f '${inspectFails}' ]; then
      echo 'Cannot connect to the Docker daemon' >&2
      exit 1
    fi
    echo 'sha256:present-dev'
    ;;
  *"{{json .Config.Labels}}"*) echo '{}' ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(inspectFails, '1')
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const failedPreview = await connection.request({
      op: 'deploy.image',
      args: { for: 'deploy.recreate' },
    })
    assert.equal(failedPreview.ok, false)
    assert.equal(failedPreview.error?.code, 'unavailable')
    assert.match(failedPreview.error?.message ?? '', /could not inspect devockr\/idsh:dev/u)
    assert.doesNotMatch(failedPreview.error?.message ?? '', /is missing/u)

    await unlink(inspectFails)
    const preview = await connection.request({
      op: 'deploy.image',
      args: { for: 'deploy.recreate' },
    })
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    const previewId = (preview.data as { previewId?: unknown }).previewId
    await writeFile(inspectFails, '1')
    const answer = await connection.request({
      op: 'deploy.recreate',
      args: { previewId },
    })
    assert.equal(answer.ok, false)
    assert.equal(answer.error?.code, 'unavailable')
    assert.match(answer.error?.message ?? '', /could not inspect devockr\/idsh:dev/u)
    assert.equal(
      await readFile(path.join(host.root, 'compose.log'), 'utf8').catch(() => null),
      null,
    )
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.image reports a provenance label inspection failure', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$*" in
  *"{{json .Config.Labels}}"*)
    echo 'daemon unavailable' >&2
    exit 1
    ;;
  *"{{.Id}}"*) echo '${RUNNING_IMAGE}' ;;
esac
`,
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
  })
  const connection = client(host.socketPath)
  try {
    const preview = await connection.request({
      op: 'deploy.image',
      args: { for: 'deploy.recreate' },
    })
    assert.equal(preview.ok, false)
    assert.equal(preview.error?.code, 'unavailable')
    assert.match(preview.error?.message ?? '', /could not inspect provenance labels/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a recreate refuses a previewed :dev image that moved', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const moved = path.join(host.root, 'moved')
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$*" in
  *"{{.Id}}"*)
    if [ -f '${moved}' ]; then echo 'sha256:new-dev'; else echo 'sha256:old-dev'; fi
    ;;
  *"{{json .Config.Labels}}"*) echo '{}' ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const preview = await connection.request({
      op: 'deploy.image',
      args: { for: 'deploy.recreate' },
    })
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    const previewId = (preview.data as { previewId?: unknown }).previewId
    assert.equal(typeof previewId, 'string')
    await writeFile(moved, '1')
    const answer = await connection.request({
      op: 'deploy.recreate',
      args: { previewId },
    })
    assert.equal(answer.ok, false)
    assert.equal(answer.error?.code, 'unavailable')
    assert.match(
      answer.error?.message ?? '',
      /the :dev image changed from sha256:old-dev to sha256:new-dev since the preview; preview again before recreating/u,
    )
    assert.equal(
      await readFile(path.join(host.root, 'compose.log'), 'utf8').catch(() => null),
      null,
    )
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a rollback refuses a previewed target that moved', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const second = path.join(host.root, 'second')
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$*" in
  *"{{.Id}}"*)
    if [ -f '${second}' ]; then echo 'sha256:second-target'; else echo 'sha256:first-target'; fi
    ;;
  *"{{json .Config.Labels}}"*) echo '{}' ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const firstTarget = `sha256:${'a'.repeat(DIGEST_LENGTH)}`
  const secondTarget = `sha256:${'b'.repeat(DIGEST_LENGTH)}`
  await writeFile(path.join(host.root, 'rollback'), `${firstTarget}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const preview = await connection.request({
      op: 'deploy.image',
      args: { for: 'deploy.rollback' },
    })
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    const previewId = (preview.data as { previewId?: unknown }).previewId
    assert.equal(typeof previewId, 'string')
    await writeFile(path.join(host.root, 'rollback'), `${secondTarget}\n`)
    await writeFile(second, '1')
    const answer = await connection.request({
      op: 'deploy.rollback',
      args: { previewId },
    })
    assert.equal(answer.ok, false)
    assert.equal(answer.error?.code, 'unavailable')
    assert.match(answer.error?.message ?? '', /the rollback target moved since the preview/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a recreate that comes up dead is rolled back and logged', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'calls.log')
  const recovered = path.join(host.root, 'recovered')
  const composed = path.join(host.root, 'composed')
  // Compose "succeeds"; the first inspect says the container exited, and the tag flips a marker so
  // the inspect after the rollback sees a running container.
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `LOG="${calls}"`,
      `case "$*" in
  "compose -f docker-compose.yml -f docker-compose.dev.yml up -d --no-build")
    echo "compose up" >> "$LOG"; : > "${composed}" ;;
  *"--format {{.Image}}"*) echo "${RUNNING_IMAGE}" ;;
  *"{{.Id}}"*)
    echo "WARNING: Error loading config file" >&2
    if [ -f "${recovered}" ]; then echo "rolled-back-id"; elif [ -f "${composed}" ]; then echo "runner-id"; else echo "old-id"; fi ;;
  *"--format status="*)
    echo "WARNING: daemon deprecated flag" >&2
    echo "state $*" >> "$LOG"
    if [ -f "${recovered}" ]; then echo "status=running health=healthy image=${RUNNING_IMAGE}"; else echo "status=exited health=none image=${RUNNING_IMAGE}"; fi ;;
  "tag "*)
    echo "tag $*" >> "$LOG"; : > "${recovered}" ;;
  *) echo "other $*" >> "$LOG" ;;
esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const logPath = path.join(host.root, 'compose.log')
    await waitFor(async () =>
      (await readFile(logPath, 'utf8').catch(() => '')).includes('rolled back to'),
    )
    const log = await readFile(logPath, 'utf8')
    assert.match(log, /did not come up \(status=exited health=none\); rolling back/u)
    assert.match(log, new RegExp(`rolled back to ${RUNNING_IMAGE}; dsh is up`, 'u'))
    const recorded = await readFile(calls, 'utf8')
    // The whole log, not just the state lines: a warning that leaked anywhere is the bug.
    assert.doesNotMatch(recorded, /WARNING/u)
    const reads = recorded.split(/\r?\n/u).filter(line => line.startsWith('state '))
    assert.ok(reads.length > 0, 'the state was read')
    for (const line of reads) {
      assert.doesNotMatch(line, /WARNING/u)
      assert.match(line, / (runner-id|rolled-back-id)$/u)
    }
    assert.equal(recorded.match(/compose up/gu)?.length, 2)
    assert.match(recorded, new RegExp(`tag tag ${RUNNING_IMAGE} devockr/idsh:dev`, 'u'))
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a recreate with no healthcheck is not healthy, so it rolls back', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'calls.log')
  const composed = path.join(host.root, 'composed')
  const recovered = path.join(host.root, 'recovered')
  // Running, but the compose file declares no healthcheck: per the contract that is a failure.
  const script = [
    '#!/bin/sh',
    `LOG="${calls}"`,
    `case "$*" in
  "compose -f docker-compose.yml -f docker-compose.dev.yml up -d --no-build")
    echo "compose up" >> "$LOG"; : > "${composed}" ;;
  *"--format {{.Image}}"*) echo "${RUNNING_IMAGE}" ;;
  *"{{.Id}}"*) if [ -f "${recovered}" ]; then echo "rolled-back-id"; elif [ -f "${composed}" ]; then echo "runner-id"; else echo "old-id"; fi ;;
  *"--format status="*)
    if [ -f "${recovered}" ]; then echo "status=running health=healthy image=${RUNNING_IMAGE}"; else echo "status=running health=none image=${RUNNING_IMAGE}"; fi ;;
  "tag "*) echo "tag $*" >> "$LOG"; : > "${recovered}" ;;
esac`,
  ].join('\n')
  await writeFile(dockerPath, script, { mode: 0o755 })
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const logPath = path.join(host.root, 'compose.log')
    await waitFor(async () =>
      (await readFile(logPath, 'utf8').catch(() => '')).includes('no healthcheck'),
    )
    const log = await readFile(logPath, 'utf8')
    assert.match(
      log,
      /did not come up \(status=running health=none — no healthcheck is declared in the compose file\); rolling back/u,
    )
    assert.match(await readFile(calls, 'utf8'), new RegExp(`tag tag ${RUNNING_IMAGE}`, 'u'))
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a recreate that is still starting is waited for, not failed', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const up = path.join(host.root, 'up')
  const composed = path.join(host.root, 'composed')
  const calls = path.join(host.root, 'calls.log')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `case "$*" in
  "compose -f docker-compose.yml -f docker-compose.dev.yml up -d --no-build")
    echo "compose up" >> "${calls}"; : > "${composed}" ;;
  *"{{.Id}}"*) if [ -f "${composed}" ]; then echo "runner-id"; else echo "old-id"; fi ;;
  *"--format status="*)
    if [ -f "${up}" ]; then echo "status=running health=healthy image=${RUNNING_IMAGE}"; else echo "status=running health=starting image=${RUNNING_IMAGE}"; : > "${up}"; fi ;;
esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const logPath = path.join(host.root, 'compose.log')
    await waitFor(async () => (await readFile(logPath, 'utf8').catch(() => '')).includes('is up'))
    const log = await readFile(logPath, 'utf8')
    // The first answer was "starting": the poller waited, it did not fail or roll back.
    assert.match(log, /is up \(status=running health=healthy\)/u)
    assert.doesNotMatch(log, /rolling back/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.main verifies what it recreates and rolls back when it is dead', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const gitPath = path.join(host.root, 'git')
  const calls = path.join(host.root, 'calls.log')
  const recovered = path.join(host.root, 'recovered')
  const composed = path.join(host.root, 'composed')
  const sha = 'a'.repeat(SHA_LENGTH)
  const previousImage = `sha256:${'b'.repeat(DIGEST_LENGTH)}`
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *ls-remote*) echo "${sha} refs/heads/main" ;;
esac
exit 0
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `case "$*" in
  "run "*) exit 0 ;;
  *"--format {{.Image}}"*)
    echo "WARNING: Error loading config file" >&2
    echo "${previousImage}" ;;
  *"{{.Id}}"*)
    echo "WARNING: Error loading config file" >&2
    if [ -f "${recovered}" ]; then echo "rolled-back-id"; elif [ -f "${composed}" ]; then echo "runner-id"; else echo "old-id"; fi ;;
  *"--format status="*)
    if [ -f "${recovered}" ]; then echo "status=running health=healthy image=${previousImage}"; else echo "status=exited health=none image=${previousImage}"; fi ;;
  "tag "*) echo "tag $*" >> "${calls}"; : > "${recovered}" ;;
  "compose "*) echo "compose up" >> "${calls}"; : > "${composed}" ;;
esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.main', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const logPath = path.join(host.root, 'compose.log')
    await waitFor(async () =>
      (await readFile(logPath, 'utf8').catch(() => '')).includes('rolled back to'),
    )
    const log = await readFile(logPath, 'utf8')
    assert.match(log, /did not come up \(status=exited health=none\); rolling back/u)
    assert.match(log, new RegExp(`rolled back to ${previousImage}; dsh is up`, 'u'))
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a compose that fails is not a successful recreate, even if the container looks fine', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'calls.log')
  const composed = path.join(host.root, 'composed')
  const recovered = path.join(host.root, 'recovered')
  const tried = path.join(host.root, 'tried')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `case "$*" in
  "compose -f docker-compose.yml -f docker-compose.dev.yml up -d --no-build")
    : > "${composed}"; echo "compose up" >> "${calls}"
    if [ -f "${tried}" ]; then exit 0; else : > "${tried}"; exit 1; fi ;;
  *"--format {{.Image}}"*) echo "${RUNNING_IMAGE}" ;;
  *"{{.Id}}"*) if [ -f "${recovered}" ]; then echo "rolled-back-id"; elif [ -f "${composed}" ]; then echo "runner-id"; else echo "old-id"; fi ;;
  *"--format status="*) echo "status=running health=healthy image=${RUNNING_IMAGE}" ;;
  "tag "*) echo "tag $*" >> "${calls}"; : > "${recovered}" ;;
esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const logPath = path.join(host.root, 'compose.log')
    await waitFor(async () =>
      (await readFile(logPath, 'utf8').catch(() => '')).includes('compose exited with 1'),
    )
    const log = await readFile(logPath, 'utf8')
    assert.match(log, /did not come up \(compose exited with 1\); rolling back/u)
    // No direct-success line: the healthy container did not make the failed compose a success.
    assert.doesNotMatch(log, /^verify: dsh is up /mu)
    await waitFor(async () =>
      (await readFile(logPath, 'utf8').catch(() => '')).includes('rolled back to'),
    )
    // The rollback's own compose succeeded, and its outcome is what gets reported: the image that
    // was running before the failed recreate, not the older one in the recorded file.
    assert.match(
      await readFile(logPath, 'utf8'),
      new RegExp(`rolled back to ${RUNNING_IMAGE}; dsh is up`, 'u'),
    )
    assert.match(await readFile(calls, 'utf8'), new RegExp(`tag tag ${RUNNING_IMAGE}`, 'u'))
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a no-op up that leaves the container alone is not a failure', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'calls.log')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `case "$*" in
  "compose -f docker-compose.yml -f docker-compose.dev.yml up -d --no-build")
    echo "compose up" >> "${calls}" ;;
  "image inspect "*) echo "${RUNNING_IMAGE}" ;;
  *"{{.Id}}"*) echo "same-id" ;;
  *"--format status="*) echo "status=running health=healthy image=${RUNNING_IMAGE}" ;;
  "tag "*) echo "tag $*" >> "${calls}" ;;
esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const logPath = path.join(host.root, 'compose.log')
    // A bind-mount-only change (a profile) leaves the container alone and compose says Running:
    // that is the documented reason to recreate, and it must not be answered with a rollback.
    await waitFor(async () =>
      (await readFile(logPath, 'utf8').catch(() => '')).includes('compose left'),
    )
    const log = await readFile(logPath, 'utf8')
    assert.match(log, /compose left dsh in place \(the container is unchanged\); it is up/u)
    assert.doesNotMatch(log, /rolling back/u)
    assert.doesNotMatch(await readFile(calls, 'utf8').catch(() => ''), /tag /u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a rollback whose compose fails is reported as a failure', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'calls.log')
  const composed = path.join(host.root, 'composed')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `case "$*" in
  "compose -f docker-compose.yml -f docker-compose.dev.yml up -d --no-build")
    : > "${composed}"; echo "compose up" >> "${calls}"; exit 1 ;;
  *"{{.Id}}"*) if [ -f "${composed}" ]; then echo "runner-id"; else echo "old-id"; fi ;;
  *"--format status="*) echo "status=exited health=none image=${RUNNING_IMAGE}" ;;
  "tag "*) echo "tag $*" >> "${calls}" ;;
esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const logPath = path.join(host.root, 'compose.log')
    await waitFor(async () =>
      (await readFile(logPath, 'utf8').catch(() => '')).includes("rollback's compose exited"),
    )
    const log = await readFile(logPath, 'utf8')
    assert.match(log, /the rollback's compose exited with 1/u)
    assert.doesNotMatch(log, /rolled back to .* is up/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a recreate that ends on another image says so', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'calls.log')
  const composed = path.join(host.root, 'composed')
  const recovered = path.join(host.root, 'recovered')
  const other = `sha256:${'f'.repeat(DIGEST_LENGTH)}`
  // The image read before the swap fails, so the recorded file is the target; after the rescue the
  // container runs a different image, which is the only thing that actually says it was not restored.
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `case "$*" in
  "compose -f docker-compose.yml -f docker-compose.dev.yml up -d --no-build")
    : > "${composed}"; echo "compose up" >> "${calls}" ;;
  *"--format {{.Image}}"*) if [ -f "${composed}" ]; then echo "${other}"; fi ;;
  *"{{.Id}}"*) echo "runner-id" ;;
  *"--format status="*)
    if [ -f "${recovered}" ]; then echo "status=running health=healthy image=${other}"; else echo "status=running health=unhealthy image=${other}"; fi ;;
  "tag "*) echo "tag $*" >> "${calls}"; : > "${recovered}" ;;
esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const logPath = path.join(host.root, 'compose.log')
    await waitFor(async () =>
      (await readFile(logPath, 'utf8').catch(() => '')).includes('but the deployment runs'),
    )
    const log = await readFile(logPath, 'utf8')
    assert.match(
      log,
      new RegExp(`rolled back to ${ROLLBACK_TARGET}, but the deployment runs ${other}`, 'u'),
    )
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a failed compose that left the running container alone restores nothing', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'calls.log')
  // The recorded target predates the running container; compose fails without touching it.
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `case "$*" in
  "compose -f docker-compose.yml -f docker-compose.dev.yml up -d --no-build")
    echo "compose up" >> "${calls}"; exit 1 ;;
  *"{{.Id}}"*) echo "same-id" ;;
  *"--format status="*) echo "status=running health=healthy image=${ROLLBACK_TARGET}" ;;
  "tag "*) echo "tag $*" >> "${calls}" ;;
esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const logPath = path.join(host.root, 'compose.log')
    await waitFor(async () =>
      (await readFile(logPath, 'utf8').catch(() => '')).includes('nothing is rolled back'),
    )
    const log = await readFile(logPath, 'utf8')
    assert.match(
      log,
      /dsh is unchanged and healthy after compose exited with 1; restoring the image already running would change nothing, so nothing is rolled back/u,
    )
    // The healthy deployment was not replaced by the older recorded image.
    assert.doesNotMatch(await readFile(calls, 'utf8').catch(() => ''), /tag /u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a failed recreate that moved gcb to another socket directory reports the split', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'calls.log')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `case "$*" in
  *"up -d --no-build"*) echo "compose up" >> "${calls}"; exit 1 ;;
  *"--format status="*) echo "status=running health=healthy image=${ROLLBACK_TARGET}" ;;
  *"{{.Id}}"*) echo "same-id" ;;
  *"{{.State.Running}} {{json .Mounts}}"*)
    case "$*" in
      *"gcb-id"*) echo 'true [{"Type":"bind","Source":"/run/new-socket","Destination":"/run/git-broker"}]' ;;
      *) echo 'true [{"Type":"bind","Source":"/run/old-socket","Destination":"/run/git-broker"}]' ;;
    esac ;;
  "compose -f docker-compose.yml -f docker-compose.broker.yml -f docker-compose.dev.yml ps -q gcb")
    echo gcb-id ;;
  "tag "*) echo "tag $*" >> "${calls}" ;;
esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(checkout, 'docker-compose.broker.yml'), 'services: {}\n')
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const logPath = path.join(host.root, 'compose.log')
    await waitFor(async () =>
      (await readFile(logPath, 'utf8').catch(() => '')).includes('socket migration is incomplete'),
    )
    const log = await readFile(logPath, 'utf8')
    assert.match(
      log,
      /dsh is unchanged and healthy after compose exited with 1, but gcb mounts \/run\/new-socket at \/run\/git-broker while dsh mounts \/run\/old-socket there; the socket migration is incomplete and broker-backed Git is unavailable in dsh — rerun the full recreate to converge both containers/u,
    )
    assert.doesNotMatch(log, /nothing is rolled back/u)
    assert.doesNotMatch(await readFile(calls, 'utf8').catch(() => ''), /tag /u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a recreate restores the image that was running, not the older recorded one', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'calls.log')
  const composed = path.join(host.root, 'composed')
  const recovered = path.join(host.root, 'recovered')
  const running = `sha256:${'c'.repeat(DIGEST_LENGTH)}`
  const older = `sha256:${'d'.repeat(DIGEST_LENGTH)}`
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `case "$*" in
  "compose -f docker-compose.yml -f docker-compose.dev.yml up -d --no-build")
    : > "${composed}"; echo "compose up" >> "${calls}" ;;
  *"--format {{.Image}}"*) echo "${running}" ;;
  *"{{.Id}}"*) if [ -f "${recovered}" ]; then echo "rolled-back-id"; elif [ -f "${composed}" ]; then echo "runner-id"; else echo "old-id"; fi ;;
  *"--format status="*)
    if [ -f "${recovered}" ]; then echo "status=running health=healthy image=${running}"; else echo "status=exited health=none image=${running}"; fi ;;
  "tag "*) echo "tag $*" >> "${calls}"; : > "${recovered}" ;;
esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  // The recorded file points at an image older than the one running now.
  await writeFile(path.join(host.root, 'rollback'), `${older}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const logPath = path.join(host.root, 'compose.log')
    await waitFor(async () =>
      (await readFile(logPath, 'utf8').catch(() => '')).includes('rolled back to'),
    )
    const log = await readFile(logPath, 'utf8')
    assert.match(log, new RegExp(`rolled back to ${running}; dsh is up`, 'u'))
    const recorded = await readFile(calls, 'utf8')
    assert.match(recorded, new RegExp(`tag tag ${running} devockr/idsh:dev`, 'u'))
    assert.doesNotMatch(recorded, new RegExp(`tag tag ${older}`, 'u'))
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a rescue to a registry digest is a success, not a mismatch', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'calls.log')
  const composed = path.join(host.root, 'composed')
  const recovered = path.join(host.root, 'recovered')
  // A pulled deployment records a registry digest, while the container reports its image id.
  const digest = `ghcr.io/devockr/idsh@sha256:${'d'.repeat(DIGEST_LENGTH)}`
  const imageId = `sha256:${'c'.repeat(DIGEST_LENGTH)}`
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `case "$*" in
  "compose -f docker-compose.yml -f docker-compose.dev.yml up -d --no-build")
    : > "${composed}"; echo "compose up" >> "${calls}" ;;
  "image inspect "*) echo "${imageId}" ;;
  *"--format {{.Image}}"*) if [ -f "${composed}" ]; then echo "${imageId}"; fi ;;
  *"{{.Id}}"*) echo "runner-id" ;;
  *"--format status="*)
    if [ -f "${recovered}" ]; then echo "status=running health=healthy image=${imageId}"; else echo "status=exited health=none image=${imageId}"; fi ;;
  "tag "*) echo "tag $*" >> "${calls}"; : > "${recovered}" ;;
esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), `${digest}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const logPath = path.join(host.root, 'compose.log')
    await waitFor(async () =>
      (await readFile(logPath, 'utf8').catch(() => '')).includes('rolled back to'),
    )
    assert.match(
      await readFile(logPath, 'utf8'),
      new RegExp(`rolled back to ${digest}; dsh is up`, 'u'),
    )
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a rollback that leaves another image running is not called a success', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'calls.log')
  // The compose file starts its own image: the tag moves, compose brings that image up healthy,
  // and the deployment is not the target — which must not read as "rolled back".
  const other = `sha256:${'f'.repeat(DIGEST_LENGTH)}`
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `case "$*" in
  "compose -f docker-compose.yml -f docker-compose.dev.yml up -d --no-build")
    echo "compose up" >> "${calls}" ;;
  "image inspect "*) echo "${ROLLBACK_TARGET}" ;;
  *"--format {{.Image}}"*) echo "${other}" ;;
  *"{{.Id}}"*) echo "runner-id" ;;
  *"--format status="*) echo "status=running health=healthy image=${other}" ;;
  "tag "*) echo "tag $*" >> "${calls}" ;;
esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.rollback', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const logPath = path.join(host.root, 'compose.log')
    await waitFor(async () =>
      (await readFile(logPath, 'utf8').catch(() => '')).includes('but runs'),
    )
    const log = await readFile(logPath, 'utf8')
    assert.match(
      log,
      new RegExp(
        `is up \\(status=running health=healthy\\) but runs ${other}, not ${ROLLBACK_TARGET}`,
        'u',
      ),
    )
    assert.doesNotMatch(log, /rolled back to .*; dsh is up/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a failed compose does not spend the window waiting for a container', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'calls.log')
  // Compose fails and no container exists: the id read must not retry for the whole window, since
  // the deploy lock is held throughout.
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `case "$*" in
  "compose -f docker-compose.yml -f docker-compose.dev.yml up -d --no-build")
    echo "compose up" >> "${calls}"; exit 1 ;;
  "image inspect "*) echo "${ROLLBACK_TARGET}" ;;
  "tag "*) echo "tag $*" >> "${calls}" ;;
esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const logPath = path.join(host.root, 'compose.log')
    // The whole test's waitFor budget is 5 s: without the single attempt this took 180 s.
    await waitFor(async () =>
      (await readFile(logPath, 'utf8').catch(() => '')).includes("the rollback's compose exited"),
    )
    const log = await readFile(logPath, 'utf8')
    assert.match(log, /did not come up \(compose exited with 1\); rolling back/u)
    assert.match(log, /the rollback's compose exited with 1/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a checkout with a broker overlay gets it between the base and the channel', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'calls.log')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `echo "$*" >> "${calls}"
case "$*" in
  "compose "*) exit 1 ;;
esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(checkout, 'docker-compose.broker.yml'), 'services: {}\n')
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const logPath = path.join(host.root, 'compose.log')
    await waitFor(async () =>
      (await readFile(logPath, 'utf8').catch(() => '')).includes("the rollback's compose exited"),
    )
    const compose = (await readFile(calls, 'utf8'))
      .split(/\r?\n/u)
      .find(line => line.startsWith('compose '))
    assert.equal(
      compose,
      'compose -f docker-compose.yml -f docker-compose.broker.yml -f docker-compose.dev.yml up -d --no-build',
    )
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('the compose the broker spawns inherits its environment', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'calls.log')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `case "$*" in
  "compose "*) echo "compose-gcb=\${GCB_IMAGE:-unset}" >> "${calls}"; exit 1 ;;
esac`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(checkout, 'docker-compose.broker.yml'), 'services: {}\n')
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  const previous = process.env['GCB_IMAGE']
  process.env['GCB_IMAGE'] = 'ghcr.io/test/gcb:sha-x'
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    // The broker does not know the image; the deployment's environment has to, and compose gets it
    // from the process the broker spawned.
    await waitFor(async () =>
      (await readFile(calls, 'utf8').catch(() => '')).includes(
        'compose-gcb=ghcr.io/test/gcb:sha-x',
      ),
    )
  } finally {
    connection.close()
    await broker.close()
    if (previous === undefined) {
      delete process.env['GCB_IMAGE']
    } else {
      process.env['GCB_IMAGE'] = previous
    }
  }
})

void test('deploy.recreate without a checkout is refused', async () => {
  const host = await fakeHost()
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath: path.join(host.root, 'docker'),
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /no checkout configured/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a checkout that is not a directory is refused at boot', async () => {
  const host = await fakeHost()
  const notADirectory = path.join(host.root, 'not-a-dir')
  await writeFile(notADirectory, '')
  await assert.rejects(
    startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      checkout: notADirectory,
    }),
    /--checkout must be an existing directory/u,
  )
})

void test('a failed launch is recorded and the broker keeps serving', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(dockerPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    await unlink(dockerPath)
    const answer = await connection.request({ op: 'deploy.recreate', args: {} })
    assert.equal(answer.ok, true)
    const logPath = path.join(host.root, 'compose.log')
    let log = ''
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100))
      log = await readFile(logPath, 'utf8').catch(() => '')
      if (log.includes('spawn failed')) {
        break
      }
    }
    assert.match(log, /spawn failed/u)
    // The broker is still there: the missing client is an answer, not a crash.
    const still = await connection.request({ op: 'deploy.status', args: {} })
    assert.equal(still.ok, false)
    assert.match(JSON.stringify(still.error), /ENOENT/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.build resolves a PR, pins main and builds :dev', async () => {
  const host = await fakeHost()
  const gitLog = path.join(host.root, 'git.log')
  const dockerLog = path.join(host.root, 'docker.log')
  const gitPath = path.join(host.root, 'git')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    gitPath,
    `#!/bin/sh
echo "$*" >> '${gitLog}'
case "$*" in
  *"ls-remote origin refs/heads/*"*)
    printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\n'
    printf 'bbbbbbbb22222222222222222222222222222222 refs/heads/feat\\n'
    ;;
  *"ls-remote origin refs/pull/7/head"*)
    printf 'bbbbbbbb22222222222222222222222222222222 refs/pull/7/head\\n'
    ;;
  *" clone "*)
    for last; do :; done
    mkdir -p "$last"
    ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
echo "$*" >> '${dockerLog}'
case "$*" in
  *"--type image"*) printf '["devockr/idsh:dev@sha256:abc"]\\n' ;;
  *inspect*) echo 'sha256:prev' ;;
esac
      `,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({
      op: 'deploy.build',
      args: { pr: 7 },
    })
    assert.equal(answer.ok, true)
    assert.match(
      answer.result ?? '',
      /^built PR #7 \(feat\) \(bbbbbbbb2222[^)]*\) as devockr\/idsh:dev; main aaaaaaaa1111[^;]*; previous image /u,
    )
    const git = await readFile(gitLog, 'utf8')
    assert.match(git, /ls-remote origin refs\/pull\/7\/head/u)
    assert.match(
      git,
      /checkout --no-overlay aaaaaaaa11111111111111111111111111111111 -- Dockerfile Dockerfile\.dev entrypoint\.sh tools \.dockerignore Dockerfile\.dev\.dockerignore/u,
    )
    const docker = await readFile(dockerLog, 'utf8')
    assert.match(docker, /build --tag devockr\/idsh:dev/u)
    assert.match(docker, /--label idsh\.keep=1/u)
    assert.match(docker, /--label idsh\.source-sha=bbbbbbbb2222/u)
    assert.match(docker, /--label idsh\.main-sha=aaaaaaaa1111/u)
    assert.match(docker, /--label idsh\.root=main/u)
    assert.match(docker, /--entrypoint sh/u)
    assert.match(
      docker,
      new RegExp(`--user ${String(process.getuid?.())}:${String(process.getgid?.())}`, 'u'),
    )
    assert.match(docker, /--file .*Dockerfile\.dev/u)
    const rollback = await readFile(path.join(host.root, 'rollback'), 'utf8')
    // A pulled image's digest is the rollback target, not its local id.
    assert.equal(rollback, 'devockr/idsh:dev@sha256:abc\n')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a build restores the approved root surface after the worker runs', async () => {
  const host = await fakeHost()
  const gitLog = path.join(host.root, 'git.log')
  const dockerLog = path.join(host.root, 'docker.log')
  const buildLog = path.join(host.root, 'build.log')
  const gitPath = path.join(host.root, 'git')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    gitPath,
    `#!/bin/sh
echo "$*" >> '${gitLog}'
dir=
prev=
for arg in "$@"; do
  if [ "$prev" = "-C" ]; then dir="$arg"; fi
  prev="$arg"
done
case "$*" in
  *"ls-remote origin refs/heads/*"*)
    printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\n'
    printf 'bbbbbbbb22222222222222222222222222222222 refs/heads/feat\\n'
    ;;
  *"ls-remote origin refs/pull/7/head"*)
    printf 'bbbbbbbb22222222222222222222222222222222 refs/pull/7/head\\n'
    ;;
  *" clone "*)
    for last; do :; done
    mkdir -p "$last"
    ;;
  *"checkout --no-overlay"*)
    mkdir -p "$dir"
    printf 'APPROVED\\n' > "$dir/Dockerfile.dev"
    ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
echo "$*" >> '${dockerLog}'
case "$1" in
  image)
    case "$*" in
      *"--format {{.Id}}"*) echo 'sha256:prev' ;;
    esac
    ;;
  inspect)
    echo 'sha256:prev'
    ;;
  run)
    dir=
    for arg in "$@"; do
      case "$arg" in
        *:/src) dir=\${arg%:/src} ;;
      esac
    done
    [ -n "$dir" ] && printf 'MUTATED\\n' > "$dir/Dockerfile.dev"
    ;;
  build)
    context=
    for arg in "$@"; do context="$arg"; done
    printf 'dockerfile=%s\\n' "$(cat "$context/Dockerfile.dev" 2>/dev/null)" >> '${buildLog}'
    ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.build', args: { pr: 7 } })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.equal(await readFile(buildLog, 'utf8'), 'dockerfile=APPROVED\n')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.build rejects a target outside dev and base', async () => {
  const host = await fakeHost()
  const gitPath = path.join(host.root, 'git')
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"ls-remote origin refs/heads/*"*)
    printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\n'
    printf 'bbbbbbbb22222222222222222222222222222222 refs/heads/feat\\n'
    ;;
  *" clone "*)
    for last; do :; done
    mkdir -p "$last"
    ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath: path.join(host.root, 'docker'),
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({
      op: 'deploy.build',
      args: { sha: 'bbbbbbbb2222', target: 'x' },
    })
    assert.equal(answer.ok, false)
    assert.equal(answer.error?.code, 'bad-argument')
    assert.match(answer.error?.message ?? '', /target must be one of "dev", "base"/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.source fetches in an isolated preview clone, not the deployment checkout', async () => {
  const host = await fakeHost()
  const gitLog = path.join(host.root, 'git.log')
  const diffFile = path.join(host.root, 'root-diff')
  const originFile = path.join(host.root, 'origin')
  const gitPath = path.join(host.root, 'git')
  await writeFile(diffFile, 'Dockerfile.dev\0')
  await writeFile(originFile, '../origin.git\n')
  await writeFile(
    gitPath,
    `#!/bin/sh
echo "GIT_DIR=\${GIT_DIR:-unset} GIT_OBJECT_DIRECTORY=\${GIT_OBJECT_DIRECTORY:-unset} $*" >> '${gitLog}'
case "$*" in
  *"ls-remote origin refs/heads/*"*)
    printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\n'
    printf 'bbbbbbbb22222222222222222222222222222222 refs/heads/feat\\n'
    ;;
  *"ls-remote origin refs/pull/7/head"*)
    printf 'bbbbbbbb22222222222222222222222222222222 refs/pull/7/head\\n'
    ;;
  *" clone "*)
    for last; do :; done
    mkdir -p "$last"
    ;;
  *"remote get-url origin"*) cat '${originFile}' ;;
  *"diff --name-only"*) cat '${diffFile}' ;;
  *"ls-tree"*) echo '100644 blob' ;;
esac
`,
    { mode: 0o755 },
  )
  const physicalCheckout = path.join(host.root, 'work', 'checkout')
  await mkdir(physicalCheckout, { recursive: true })
  const checkout = path.join(host.root, 'links', 'checkout-link')
  await mkdir(path.dirname(checkout), { recursive: true })
  await symlink(physicalCheckout, checkout, 'dir')
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  const previousGitDir = process.env.GIT_DIR
  const previousObjectDirectory = process.env.GIT_OBJECT_DIRECTORY
  process.env.GIT_DIR = path.join(checkout, '.git')
  process.env.GIT_OBJECT_DIRECTORY = path.join(checkout, '.git', 'objects')
  try {
    const preview = await connection.request({ op: 'deploy.source', args: { pr: 7 } })
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    const lines = (await readFile(gitLog, 'utf8')).split('\n').filter(line => line !== '')
    assert.ok(lines.every(line => line.startsWith('GIT_DIR=unset GIT_OBJECT_DIRECTORY=unset ')))
    assert.ok(lines.some(line => line.includes(`-C ${checkout} ls-remote origin refs/heads/*`)))
    assert.ok(!lines.some(line => line.includes(`-C ${checkout} fetch`)))
    assert.ok(lines.some(line => /-C \S*preview-\S* fetch --quiet origin/u.test(line)))
    const relativeOrigin = path.resolve(physicalCheckout, '../origin.git')
    assert.ok(lines.some(line => line.includes(`remote set-url origin ${relativeOrigin}`)))

    await writeFile(originFile, 'https://github.com/devockr/idsh.git\n')
    await writeFile(gitLog, '')
    const second = await connection.request({ op: 'deploy.source', args: { pr: 7 } })
    assert.equal(second.ok, true, JSON.stringify(second.error))
    const secondLines = (await readFile(gitLog, 'utf8')).split('\n')
    assert.ok(
      secondLines.some(line =>
        line.includes('remote set-url origin https://github.com/devockr/idsh.git'),
      ),
    )

    await writeFile(originFile, 'git@github.com:devockr/idsh.git\n')
    await writeFile(gitLog, '')
    const third = await connection.request({ op: 'deploy.source', args: { pr: 7 } })
    assert.equal(third.ok, true, JSON.stringify(third.error))
    const thirdLines = (await readFile(gitLog, 'utf8')).split('\n')
    assert.ok(
      thirdLines.some(line =>
        line.includes('remote set-url origin git@github.com:devockr/idsh.git'),
      ),
    )
  } finally {
    if (previousGitDir === undefined) {
      delete process.env.GIT_DIR
    } else {
      process.env.GIT_DIR = previousGitDir
    }
    if (previousObjectDirectory === undefined) {
      delete process.env.GIT_OBJECT_DIRECTORY
    } else {
      process.env.GIT_OBJECT_DIRECTORY = previousObjectDirectory
    }
    connection.close()
    await broker.close()
  }
})

void test('deploy.source and deploy.build report and bind root changes', async t => {
  const host = await fakeHost()
  const dockerLog = path.join(host.root, 'docker.log')
  const gitLog = path.join(host.root, 'git.log')
  const diffFile = path.join(host.root, 'root-diff')
  const ignoreExists = path.join(host.root, 'dev-ignore-exists')
  const ignoreIsDir = path.join(host.root, 'dev-ignore-is-dir')
  const ignoreSymlink = path.join(host.root, 'dev-ignore-symlink')
  const dockerfileDevExists = path.join(host.root, 'dockerfile-dev-exists')
  const dockerfileExists = path.join(host.root, 'dockerfile-exists')
  const gcbTimedOut = path.join(host.root, 'gcb-timed-out')
  const badOrigin = path.join(host.root, 'bad-origin')
  const sshOrigin = path.join(host.root, 'ssh-origin')
  const gitOrigin = path.join(host.root, 'git-origin')
  const dockerfileDevSymlink = path.join(host.root, 'dockerfile-dev-symlink')
  const approvalFile = path.join(host.root, 'approval.json')
  const mainSha = 'aaaaaaaa11111111111111111111111111111111'
  const headSha = 'bbbbbbbb22222222222222222222222222222222'
  const dockerPath = path.join(host.root, 'docker')
  const gitPath = path.join(host.root, 'git')
  await writeFile(dockerfileDevExists, '')
  await writeFile(dockerfileExists, '')
  await writeFile(diffFile, 'Dockerfile.dev\0tools/dev/probe.ts\0entrypoint.sh\0README.md\0')
  await writeFile(
    approvalFile,
    `${JSON.stringify({
      headRefOid: headSha,
      reviews: [
        {
          state: 'APPROVED',
          authorAssociation: 'MEMBER',
          author: { login: 'reviewer' },
          commit: { oid: headSha },
          submittedAt: '2026-12-17T00:00:00Z',
        },
      ],
    })}\n`,
  )
  await writeFile(
    gitPath,
    `#!/bin/sh
      echo "$*" >> '${gitLog}'
      case "$*" in
      *"ls-remote origin refs/heads/*"*)
        printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\n'
        printf 'bbbbbbbb22222222222222222222222222222222 refs/heads/feat\\n'
        ;;
      *"ls-remote origin refs/pull/82/head"*)
        printf 'bbbbbbbb22222222222222222222222222222222 refs/pull/82/head\\n'
        ;;
        *"diff --name-only --no-renames"*)
          echo "trace: git diff" >&2
          cat '${diffFile}'
          ;;
          *"remote get-url origin"*)
            if [ -f '${badOrigin}' ]; then
              echo 'https://evilgithub.com/devockr/idsh.git'
            elif [ -f '${sshOrigin}' ]; then
              echo 'ssh://git@GitHub.com/devockr/idsh.git'
            elif [ -f '${gitOrigin}' ]; then
              echo 'git://GitHub.com/devockr/idsh.git'
            else
              echo 'https://github.com/devockr/idsh.git'
            fi
            ;;
        *ls-tree*Dockerfile.dev.dockerignore*)
          if [ -f '${ignoreExists}' ]; then
            printf '100644 blob\\n'
          elif [ -f '${ignoreIsDir}' ]; then
            printf '040000 tree\\n'
          elif [ -f '${ignoreSymlink}' ]; then
            printf '120000 blob\\n'
          fi
          ;;
          *ls-tree*Dockerfile.dev*)
            if [ -f '${dockerfileDevExists}' ]; then
              printf '100644 blob\\n'
            elif [ -f '${dockerfileDevSymlink}' ]; then
              printf '120000 blob\\n'
            fi
          ;;
          *ls-tree*Dockerfile*)
            if [ -f '${dockerfileExists}' ]; then
              printf '100644 blob\\n'
            fi
          ;;
      *" clone "*)
        for last; do :; done
        mkdir -p "$last"
        ;;
    esac
    `,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
    echo "$*" >> '${dockerLog}'
        case "$*" in
          *"RootFS.Layers"*)
            case "$*" in
              *"base-source-"*) printf '["sha256:base1","sha256:base2"]\\n' ;;
              *) printf '["sha256:base1","sha256:base2","sha256:dev"]\\n' ;;
            esac
            ;;
          *"--type image"*) printf '["devockr/idsh:dev@sha256:abc"]\\n' ;;
      *inspect*) echo 'sha256:prev' ;;
    esac
    `,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const gcbSocketDir = path.join(host.root, 'gcb-socket')
  const gcbSocket = path.join(gcbSocketDir, 'broker.sock')
  await mkdir(gcbSocketDir, { recursive: true })
  const gcbRequests: Record<string, unknown>[] = []
  const decoyRequests: string[] = []
  const decoyServer = net.createServer(socket => {
    decoyRequests.push('request')
    socket.end(
      `${JSON.stringify({
        ok: true,
        stdout: JSON.stringify({ headRefOid: '0'.repeat(headSha.length), reviews: [] }),
        stderr: '',
        exitCode: 0,
        truncated: false,
        timedOut: false,
      })}\n`,
    )
  })
  const decoySocket = path.join(checkout, '.dsh', 'git-broker', 'broker.sock')
  await mkdir(path.dirname(decoySocket), { recursive: true })
  await new Promise<void>((resolve, reject) => {
    decoyServer.once('error', reject)
    decoyServer.listen(decoySocket, resolve)
  })
  t.after(
    () =>
      new Promise<void>(resolve => {
        decoyServer.close(() => resolve())
      }),
  )
  const gcbServer = net.createServer(socket => {
    let buffer = ''
    socket.on('data', async (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const newline = buffer.indexOf('\n')
      if (newline < 0) {
        return
      }
      const request = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>
      gcbRequests.push(request)
      if (
        await stat(gcbTimedOut).then(
          () => true,
          () => false,
        )
      ) {
        socket.end(
          `${JSON.stringify({
            ok: true,
            stdout: '',
            stderr: '',
            exitCode: 0,
            truncated: false,
            timedOut: true,
          })}\n`,
        )
        return
      }
      const approval = JSON.parse(await readFile(approvalFile, 'utf8')) as {
        headRefOid: string
        reviews: unknown[]
      }
      socket.end(
        `${JSON.stringify({
          ok: true,
          stdout: JSON.stringify({
            headRefOid: approval.headRefOid,
            reviews: approval.reviews,
          }),
          stderr: '',
          exitCode: 0,
          truncated: false,
          timedOut: false,
        })}\n`,
      )
    })
  })
  await new Promise<void>((resolve, reject) => {
    gcbServer.once('error', reject)
    gcbServer.listen(gcbSocket, resolve)
  })
  t.after(
    () =>
      new Promise<void>(resolve => {
        gcbServer.close(() => resolve())
      }),
  )
  const checkoutHop = path.join(checkout, 'gcb-hop')
  await symlink(gcbSocketDir, checkoutHop)
  const gcbAlias = path.join(host.root, 'gcb-alias')
  await symlink(checkoutHop, gcbAlias)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
    gcbSocket: path.join(gcbAlias, 'broker.sock'),
  })
  // The container can replace a link inside checkout after startup. The broker must use the
  // canonical socket path it validated, not the alias spelling that now leads to the decoy.
  await unlink(checkoutHop)
  await symlink(path.dirname(decoySocket), checkoutHop)
  const connection = client(host.socketPath)
  try {
    const preview = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    assert.equal(
      preview.result,
      `PR #82 (feat); source ${headSha}; main ${mainSha}; root changes in source: Dockerfile.dev, tools/dev/probe.ts; base root changes in source: entrypoint.sh`,
    )
    const previewId = (preview.data as { previewId?: unknown }).previewId
    assert.equal(typeof previewId, 'string')
    if (typeof previewId !== 'string' || previewId === '') {
      throw new Error('the preview did not return an identity')
    }
    assert.deepEqual(preview.data, {
      previewId,
      rootChanges: ['Dockerfile.dev', 'tools/dev/probe.ts', 'entrypoint.sh'],
      devRootChanges: ['Dockerfile.dev', 'tools/dev/probe.ts'],
      nonDevRootChanges: ['entrypoint.sh'],
      omittedRootChanges: 0,
      omittedDevRootChanges: 0,
      omittedNonDevRootChanges: 0,
      sourceRootAvailable: true,
      sourceRootIncludesBase: true,
      sourceRootBlockedReason: null,
      sourceSha: headSha,
      mainSha,
    })
    const shaPreview = await connection.request({
      op: 'deploy.source',
      args: { sha: 'bbbbbbbb2222' },
    })
    assert.equal(shaPreview.ok, true, JSON.stringify(shaPreview.error))
    assert.equal(
      shaPreview.result,
      `branch feat; source ${headSha}; main ${mainSha}; root changes in source: Dockerfile.dev, tools/dev/probe.ts; base root changes in source: entrypoint.sh; source root unavailable: source-root dev builds require a PR with a human approval`,
    )
    const shaPreviewId = (shaPreview.data as { previewId?: unknown }).previewId
    assert.equal(typeof shaPreviewId, 'string')
    assert.equal(await readFile(dockerLog, 'utf8').catch(() => ''), '')
    const mainBuild = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'main', previewId },
    })
    assert.equal(mainBuild.ok, true, JSON.stringify(mainBuild.error))
    assert.match(
      mainBuild.result ?? '',
      /; root files from main; root changes in source ignored: Dockerfile\.dev, tools\/dev\/probe\.ts, entrypoint\.sh$/u,
    )
    assert.match(await readFile(gitLog, 'utf8'), /checkout --no-overlay aaaa/u)
    await writeFile(diffFile, 'entrypoint.sh\0README.md\0')
    const fresh = await connection.request({ op: 'deploy.build', args: { pr: 82 } })
    assert.equal(fresh.ok, true, JSON.stringify(fresh.error))
    assert.match(
      fresh.result ?? '',
      /; root files from main; root changes in source ignored: entrypoint\.sh$/u,
    )
    await writeFile(diffFile, 'Dockerfile.dev\0tools/dev/probe.ts\0entrypoint.sh\0README.md\0')
    const firstPreview = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    const firstId = (firstPreview.data as { previewId?: unknown }).previewId
    assert.equal(typeof firstId, 'string')
    if (typeof firstId !== 'string') {
      throw new Error('the third preview did not return an identity')
    }
    await writeFile(diffFile, 'entrypoint.sh\0README.md\0')
    const secondPreview = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(secondPreview.ok, true, JSON.stringify(secondPreview.error))
    const secondId = (secondPreview.data as { previewId?: unknown }).previewId
    assert.equal(typeof secondId, 'string')
    if (typeof secondId !== 'string' || secondId === firstId) {
      throw new Error('the fourth preview did not return a distinct identity')
    }
    await writeFile(diffFile, 'Dockerfile.dev\0README.md\0')
    await writeFile(gitLog, '')
    await writeFile(dockerLog, '')
    const sourceBuilt = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source', rootIncludesBase: true, previewId: firstId },
    })
    assert.equal(sourceBuilt.ok, true, JSON.stringify(sourceBuilt.error))
    assert.match(
      sourceBuilt.result ?? '',
      /; root files from source; root changes from source: Dockerfile\.dev, tools\/dev\/probe\.ts; base root changes from source: entrypoint\.sh$/u,
    )
    const sourceDocker = await readFile(dockerLog, 'utf8')
    assert.match(
      sourceDocker,
      /build --target base --tag devockr\/idsh:base-source-bbbbbbbb2222 --label idsh\.keep=1 --build-arg NPM_REGISTRY=\S+ /u,
    )
    assert.doesNotMatch(sourceDocker, /--tag devockr\/idsh:base /u)
    assert.match(
      sourceDocker,
      /build --tag devockr\/idsh:dev --label idsh\.keep=1 --label idsh\.build-attempt=[0-9a-f-]+ --build-arg BASE=devockr\/idsh:base-source-bbbbbbbb2222 /u,
    )
    assert.match(sourceDocker, /image rm devockr\/idsh:base-source-bbbbbbbb2222/u)
    assert.doesNotMatch(await readFile(gitLog, 'utf8'), /checkout --no-overlay/u)
    const legacySecond = await connection.request({ op: 'deploy.build', args: { pr: 82 } })
    assert.equal(legacySecond.ok, true, JSON.stringify(legacySecond.error))
    assert.match(
      legacySecond.result ?? '',
      /; root files from main; root changes in source ignored: entrypoint\.sh$/u,
    )
    const consumedLegacyToken = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'main', previewId: secondId },
    })
    assert.equal(consumedLegacyToken.ok, false)
    assert.match(consumedLegacyToken.error?.message ?? '', /preview is no longer available/u)
    await writeFile(diffFile, 'entrypoint.sh\0README.md\0')
    const inheritedPreview = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(inheritedPreview.ok, true, JSON.stringify(inheritedPreview.error))
    const inheritedId = (inheritedPreview.data as { previewId?: unknown }).previewId
    if (typeof inheritedId !== 'string') {
      throw new Error('the inherited preview did not return an identity')
    }
    assert.equal(
      (inheritedPreview.data as { sourceRootAvailable?: unknown }).sourceRootAvailable,
      true,
    )
    const baseOnlySource = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source', rootIncludesBase: true, previewId: inheritedId },
    })
    assert.equal(baseOnlySource.ok, true, JSON.stringify(baseOnlySource.error))
    assert.match(
      baseOnlySource.result ?? '',
      /; root files from source; base root changes from source: entrypoint\.sh$/u,
    )
    await writeFile(diffFile, 'README.md\0')
    const noRootPreview = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(noRootPreview.ok, true, JSON.stringify(noRootPreview.error))
    const noRootId = (noRootPreview.data as { previewId?: unknown }).previewId
    if (typeof noRootId !== 'string') {
      throw new Error('the no-root preview did not return an identity')
    }
    const noRootSource = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source', rootIncludesBase: true, previewId: noRootId },
    })
    assert.equal(noRootSource.ok, false)
    assert.match(
      noRootSource.error?.message ?? '',
      /source root requires a preview with changed root files/u,
    )
    const replay = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'main', previewId: firstId },
    })
    assert.equal(replay.ok, false)
    assert.match(replay.error?.message ?? '', /preview is no longer available/u)
    const missing = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source' },
    })
    assert.equal(missing.ok, false)
    assert.match(missing.error?.message ?? '', /a root choice requires the preview/u)
    const mismatch = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source', rootIncludesBase: true, previewId: shaPreviewId },
    })
    assert.equal(mismatch.ok, false)
    assert.match(mismatch.error?.message ?? '', /preview does not match this build request/u)
    const refused = await connection.request({
      op: 'deploy.build',
      args: { target: 'base', root: 'source', previewId: 'unused' },
    })
    assert.equal(refused.ok, false)
    assert.match(
      refused.error?.message ?? '',
      /target base builds main; root source is not available/u,
    )
    const sourceRootArg = await connection.request({
      op: 'deploy.source',
      args: { pr: 82, root: 'source' },
    })
    assert.equal(sourceRootArg.ok, false)
    assert.match(sourceRootArg.error?.message ?? '', /unknown argument "root"/u)
    await writeFile(diffFile, '.dockerignore\0entrypoint.sh\0')
    await writeFile(ignoreExists, '')
    const withIgnore = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(withIgnore.ok, true, JSON.stringify(withIgnore.error))
    assert.equal(
      withIgnore.result,
      `PR #82 (feat); source ${headSha}; main ${mainSha}; base root changes in source: .dockerignore, entrypoint.sh`,
    )
    assert.equal((withIgnore.data as { sourceRootAvailable?: unknown }).sourceRootAvailable, true)
    assert.deepEqual((withIgnore.data as { devRootChanges?: unknown }).devRootChanges, [])
    assert.deepEqual((withIgnore.data as { nonDevRootChanges?: unknown }).nonDevRootChanges, [
      '.dockerignore',
      'entrypoint.sh',
    ])
    await unlink(ignoreExists)
    const fallback = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(fallback.ok, true, JSON.stringify(fallback.error))
    assert.equal(
      fallback.result,
      `PR #82 (feat); source ${headSha}; main ${mainSha}; root changes in source: .dockerignore; base root changes in source: entrypoint.sh`,
    )
    assert.equal((fallback.data as { sourceRootAvailable?: unknown }).sourceRootAvailable, true)
    assert.deepEqual((fallback.data as { devRootChanges?: unknown }).devRootChanges, [
      '.dockerignore',
    ])
    assert.deepEqual((fallback.data as { nonDevRootChanges?: unknown }).nonDevRootChanges, [
      'entrypoint.sh',
    ])
    const many = `${Array.from(
      { length: 3000 },
      // oxlint-disable-next-line no-magic-numbers -- a long path makes the preview exceed its budget
      (_, index) => `tools/dev/${String(index)}-${'x'.repeat(120)}`,
    ).join('\0')}\0`
    await writeFile(diffFile, many)
    const huge = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(huge.ok, true, JSON.stringify(huge.error))
    assert.equal(typeof (huge.data as { previewId?: unknown }).previewId, 'string')
    assert.ok(((huge.data as { devRootChanges?: string[] }).devRootChanges?.length ?? 0) > 0)
    assert.ok(((huge.data as { omittedDevRootChanges?: number }).omittedDevRootChanges ?? 0) > 0)
    // oxlint-disable-next-line no-magic-numbers -- the broker's structured preview budget is 256 KiB
    assert.ok(Buffer.byteLength(JSON.stringify(huge.data), 'utf8') <= 300 * 1024)
    assert.match(huge.result ?? '', /more/u)
    await writeFile(diffFile, '.dockerignore\0entrypoint.sh\0')
    await writeFile(ignoreIsDir, '')
    const withIgnoreDir = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(withIgnoreDir.ok, true, JSON.stringify(withIgnoreDir.error))
    assert.deepEqual((withIgnoreDir.data as { devRootChanges?: unknown }).devRootChanges, [
      '.dockerignore',
    ])
    await unlink(ignoreIsDir)
    await writeFile(ignoreSymlink, '')
    const withIgnoreSymlink = await connection.request({
      op: 'deploy.source',
      args: { pr: 82 },
    })
    assert.equal(withIgnoreSymlink.ok, true, JSON.stringify(withIgnoreSymlink.error))
    assert.deepEqual((withIgnoreSymlink.data as { devRootChanges?: unknown }).devRootChanges, [
      '.dockerignore',
    ])
    await unlink(ignoreSymlink)
    await writeFile(diffFile, 'tools/dev/probe.ts \0README.md\0')
    const spaced = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(spaced.ok, true, JSON.stringify(spaced.error))
    assert.equal(
      spaced.result,
      `PR #82 (feat); source ${headSha}; main ${mainSha}; root changes in source: "tools/dev/probe.ts "`,
    )
    assert.deepEqual((spaced.data as { devRootChanges?: unknown }).devRootChanges, [
      'tools/dev/probe.ts ',
    ])
    await unlink(dockerfileDevExists)
    await writeFile(diffFile, 'Dockerfile.dev\0README.md\0')
    const deleted = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(deleted.ok, true, JSON.stringify(deleted.error))
    assert.equal(
      deleted.result,
      `PR #82 (feat); source ${headSha}; main ${mainSha}; root changes in source: Dockerfile.dev; source root unavailable: the source deletes Dockerfile.dev or makes it a non-file`,
    )
    assert.equal((deleted.data as { sourceRootAvailable?: unknown }).sourceRootAvailable, false)
    const deletedId = (deleted.data as { previewId?: unknown }).previewId
    if (typeof deletedId !== 'string') {
      throw new Error('the deletion preview did not return an identity')
    }
    const deletedBuild = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source', rootIncludesBase: true, previewId: deletedId },
    })
    assert.equal(deletedBuild.ok, false)
    assert.match(
      deletedBuild.error?.message ?? '',
      /source root is unavailable: the source deletes Dockerfile\.dev/u,
    )
    await writeFile(dockerfileDevSymlink, '')
    const symlinked = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(symlinked.ok, true, JSON.stringify(symlinked.error))
    assert.equal((symlinked.data as { sourceRootAvailable?: unknown }).sourceRootAvailable, false)
    assert.match(symlinked.result ?? '', /source root unavailable/u)
    await unlink(dockerfileDevSymlink)
    const oversized = `${Array.from(
      { length: 6000 },
      // oxlint-disable-next-line no-magic-numbers -- a long path exceeds the Git capture limit
      (_, index) => `tools/dev/${String(index)}-${'y'.repeat(200)}`,
    ).join('\0')}\0`
    await writeFile(diffFile, oversized)
    const incomplete = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(incomplete.ok, true, JSON.stringify(incomplete.error))
    assert.match(incomplete.result ?? '', /exceeded the capture limit/u)
    assert.deepEqual((incomplete.data as { rootChanges?: unknown }).rootChanges, [])
    const incompleteBuild = await connection.request({ op: 'deploy.build', args: { pr: 82 } })
    assert.equal(incompleteBuild.ok, true, JSON.stringify(incompleteBuild.error))
    assert.match(
      incompleteBuild.result ?? '',
      /; root files from main; source root unavailable: the root-surface diff exceeded the capture limit; the inventory is incomplete$/u,
    )
    const longDevPaths = Array.from(
      { length: 20 },
      // oxlint-disable-next-line no-magic-numbers -- reach the preview text cap while inventory fits
      (_, index) => `tools/dev/${String(index)}-${'z'.repeat(3900)}`,
    )
    await writeFile(diffFile, `${longDevPaths.join('\0')}\0entrypoint.sh\0`)
    const truncatedPreview = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(truncatedPreview.ok, true, JSON.stringify(truncatedPreview.error))
    assert.equal((truncatedPreview as { truncated?: unknown }).truncated, true)
    assert.deepEqual((truncatedPreview.data as { nonDevRootChanges?: unknown }).nonDevRootChanges, [
      'entrypoint.sh',
    ])
    assert.equal(
      (truncatedPreview.data as { sourceRootAvailable?: unknown }).sourceRootAvailable,
      true,
    )
    assert.doesNotMatch(truncatedPreview.result ?? '', /base root changes/u)
    await writeFile(diffFile, 'entrypoint.sh\0README.md\0')
    const approvalPreview = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(approvalPreview.ok, true, JSON.stringify(approvalPreview.error))
    const approvalId = (approvalPreview.data as { previewId?: unknown }).previewId
    if (typeof approvalId !== 'string') {
      throw new Error('the approval preview did not return an identity')
    }
    await writeFile(
      approvalFile,
      `${JSON.stringify({
        headRefOid: headSha,
        reviews: [
          {
            state: 'APPROVED',
            authorAssociation: 'NONE',
            author: { login: 'coderabbitai' },
            commit: { oid: headSha },
            submittedAt: '2026-12-17T00:00:00Z',
          },
        ],
      })}\n`,
    )
    const botApproved = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source', rootIncludesBase: true, previewId: approvalId },
    })
    assert.equal(botApproved.ok, false)
    assert.match(botApproved.error?.message ?? '', /no human approval/u)
    const contributorPreview = await connection.request({
      op: 'deploy.source',
      args: { pr: 82 },
    })
    assert.equal(contributorPreview.ok, true, JSON.stringify(contributorPreview.error))
    const contributorId = (contributorPreview.data as { previewId?: unknown }).previewId
    if (typeof contributorId !== 'string') {
      throw new Error('the contributor preview did not return an identity')
    }
    await writeFile(
      approvalFile,
      `${JSON.stringify({
        headRefOid: headSha,
        reviews: [
          {
            state: 'APPROVED',
            authorAssociation: 'CONTRIBUTOR',
            author: { login: 'contributor' },
            commit: { oid: headSha },
            submittedAt: '2026-12-17T00:00:00Z',
          },
        ],
      })}\n`,
    )
    const contributorApproved = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source', rootIncludesBase: true, previewId: contributorId },
    })
    assert.equal(contributorApproved.ok, false)
    assert.match(contributorApproved.error?.message ?? '', /no human approval/u)
    const ackPreview = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(ackPreview.ok, true, JSON.stringify(ackPreview.error))
    const ackId = (ackPreview.data as { previewId?: unknown }).previewId
    if (typeof ackId !== 'string') {
      throw new Error('the acknowledgement preview did not return an identity')
    }
    const withoutAck = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source', previewId: ackId },
    })
    assert.equal(withoutAck.ok, false)
    assert.match(withoutAck.error?.message ?? '', /updated host-ops confirmation/u)
    const withdrawnPreview = await connection.request({
      op: 'deploy.source',
      args: { pr: 82 },
    })
    assert.equal(withdrawnPreview.ok, true, JSON.stringify(withdrawnPreview.error))
    const withdrawnId = (withdrawnPreview.data as { previewId?: unknown }).previewId
    if (typeof withdrawnId !== 'string') {
      throw new Error('the withdrawn-approval preview did not return an identity')
    }
    await writeFile(
      approvalFile,
      `${JSON.stringify({
        headRefOid: headSha,
        reviews: [
          {
            state: 'APPROVED',
            authorAssociation: 'MEMBER',
            author: { login: 'reviewer' },
            commit: { oid: headSha },
            submittedAt: '2026-12-17T00:00:00Z',
          },
          {
            state: 'CHANGES_REQUESTED',
            authorAssociation: 'MEMBER',
            author: { login: 'reviewer' },
            commit: { oid: headSha },
            submittedAt: '2026-12-17T01:00:00Z',
          },
        ],
      })}\n`,
    )
    const withdrawn = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source', rootIncludesBase: true, previewId: withdrawnId },
    })
    assert.equal(withdrawn.ok, false)
    assert.match(withdrawn.error?.message ?? '', /no human approval/u)
    const reversedPreview = await connection.request({
      op: 'deploy.source',
      args: { pr: 82 },
    })
    assert.equal(reversedPreview.ok, true, JSON.stringify(reversedPreview.error))
    const reversedId = (reversedPreview.data as { previewId?: unknown }).previewId
    if (typeof reversedId !== 'string') {
      throw new Error('the reversed-withdrawal preview did not return an identity')
    }
    await writeFile(
      approvalFile,
      `${JSON.stringify({
        headRefOid: headSha,
        reviews: [
          {
            state: 'CHANGES_REQUESTED',
            authorAssociation: 'MEMBER',
            author: { login: 'reviewer' },
            commit: { oid: headSha },
            submittedAt: '2026-12-17T01:00:00Z',
          },
          {
            state: 'APPROVED',
            authorAssociation: 'MEMBER',
            author: { login: 'reviewer' },
            commit: { oid: headSha },
            submittedAt: '2026-12-17T00:00:00Z',
          },
        ],
      })}\n`,
    )
    const reversedWithdrawn = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source', rootIncludesBase: true, previewId: reversedId },
    })
    assert.equal(reversedWithdrawn.ok, false)
    assert.match(reversedWithdrawn.error?.message ?? '', /no human approval/u)
    await writeFile(gcbTimedOut, '')
    const timedOutPreview = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(timedOutPreview.ok, true, JSON.stringify(timedOutPreview.error))
    const timedOutId = (timedOutPreview.data as { previewId?: unknown }).previewId
    if (typeof timedOutId !== 'string') {
      throw new Error('the timed-out approval preview did not return an identity')
    }
    const timedOut = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source', rootIncludesBase: true, previewId: timedOutId },
    })
    assert.equal(timedOut.ok, false)
    assert.match(timedOut.error?.message ?? '', /gcb approval query timed out/u)
    await unlink(gcbTimedOut)
    await unlink(dockerfileExists)
    await writeFile(diffFile, 'Dockerfile\0README.md\0')
    const deletedDockerfile = await connection.request({
      op: 'deploy.source',
      args: { pr: 82 },
    })
    assert.equal(deletedDockerfile.ok, true, JSON.stringify(deletedDockerfile.error))
    const deletedData = deletedDockerfile.data as {
      sourceRootAvailable?: unknown
      sourceRootBlockedReason?: unknown
    }
    assert.equal(deletedData.sourceRootAvailable, false)
    assert.match(String(deletedData.sourceRootBlockedReason ?? ''), /Dockerfile/u)
    await writeFile(diffFile, 'Dockerfile.dev\0tools/dev/probe.ts\0entrypoint.sh\0README.md\0')
    await writeFile(dockerfileExists, '')
    await writeFile(dockerfileDevExists, '')
    await writeFile(
      approvalFile,
      `${JSON.stringify({
        headRefOid: headSha,
        reviews: [
          {
            state: 'APPROVED',
            authorAssociation: 'MEMBER',
            author: { login: 'reviewer' },
            commit: { oid: headSha },
            submittedAt: '2026-12-17T00:00:00Z',
          },
        ],
      })}\n`,
    )
    await writeFile(badOrigin, '')
    const badOriginPreview = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(badOriginPreview.ok, true, JSON.stringify(badOriginPreview.error))
    const badOriginId = (badOriginPreview.data as { previewId?: unknown }).previewId
    if (typeof badOriginId !== 'string') {
      throw new Error('the bad-origin preview did not return an identity')
    }
    const badOriginBuild = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source', rootIncludesBase: true, previewId: badOriginId },
    })
    assert.equal(badOriginBuild.ok, false)
    assert.match(badOriginBuild.error?.message ?? '', /requires a GitHub origin/u)
    await unlink(badOrigin)
    await writeFile(sshOrigin, '')
    const sshOriginPreview = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(sshOriginPreview.ok, true, JSON.stringify(sshOriginPreview.error))
    const sshOriginId = (sshOriginPreview.data as { previewId?: unknown }).previewId
    if (typeof sshOriginId !== 'string') {
      throw new Error('the mixed-case ssh-origin preview did not return an identity')
    }
    const sshOriginBuild = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source', rootIncludesBase: true, previewId: sshOriginId },
    })
    assert.equal(sshOriginBuild.ok, true, JSON.stringify(sshOriginBuild.error))
    await unlink(sshOrigin)
    await writeFile(gitOrigin, '')
    const gitOriginPreview = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(gitOriginPreview.ok, true, JSON.stringify(gitOriginPreview.error))
    const gitOriginId = (gitOriginPreview.data as { previewId?: unknown }).previewId
    if (typeof gitOriginId !== 'string') {
      throw new Error('the mixed-case git-origin preview did not return an identity')
    }
    const gitOriginBuild = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source', rootIncludesBase: true, previewId: gitOriginId },
    })
    assert.equal(gitOriginBuild.ok, true, JSON.stringify(gitOriginBuild.error))
    await unlink(gitOrigin)
    assert.ok(gcbRequests.length > 0)
    assert.ok(
      gcbRequests.every(
        request => request['ghAction'] === 'pr:view' && request['path'] === 'devockr/idsh',
      ),
    )
  } finally {
    connection.close()
    await broker.close()
    assert.deepEqual(decoyRequests, [])
  }
})

/** A dev-build rig whose docker lists labelled images, so the sweep's keep set is exercised. */
async function sweepRig(base: 'missing' | 'present'): Promise<{
  host: FakeHost
  dockerLog: string
  connection: Client
  close(): Promise<void>
}> {
  const host = await fakeHost()
  const dockerLog = path.join(host.root, 'docker.log')
  const gitPath = path.join(host.root, 'git')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"ls-remote origin refs/heads/*"*)
    printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\n'
    printf 'bbbbbbbb22222222222222222222222222222222 refs/heads/feat\\n'
    ;;
  *"ls-remote origin refs/pull/7/head"*)
    printf 'bbbbbbbb22222222222222222222222222222222 refs/pull/7/head\\n'
    ;;
  *" clone "*)
    for last; do :; done
    mkdir -p "$last"
    ;;
esac
`,
    { mode: 0o755 },
  )
  const baseArm =
    base === 'present'
      ? `printf 'sha256:2222\\n' ;;`
      : `echo "Error response from daemon: No such image" >&2; exit 1 ;;`
  await writeFile(
    dockerPath,
    `#!/bin/sh
echo "$*" >> '${dockerLog}'
case "$*" in
  *"image ls --quiet --no-trunc --filter label=idsh.keep=1"*)
    printf 'sha256:1111\\nsha256:2222\\nsha256:3333\\n'
    ;;
  *"image inspect --format {{.Id}} devockr/idsh:dev"*)
    printf 'sha256:1111\\n'
    ;;
  *"image inspect --format {{.Id}} devockr/idsh:base"*)
    ${baseArm}
  *inspect*)
    printf 'sha256:prev\\n'
    ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  return {
    host,
    dockerLog,
    connection,
    close: async () => {
      connection.close()
      await broker.close()
    },
  }
}

void test('deploy.build sweeps nothing when the base cannot be resolved', async () => {
  const rig = await sweepRig('missing')
  try {
    const answer = await rig.connection.request({ op: 'deploy.build', args: { pr: 7 } })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(
      answer.result ?? '',
      /the base image could not be resolved, so nothing was removed/u,
    )
    assert.doesNotMatch(await readFile(rig.dockerLog, 'utf8'), /image rm/u)
  } finally {
    await rig.close()
  }
})

void test('deploy.build keeps the base and removes only superseded images', async () => {
  const rig = await sweepRig('present')
  try {
    const answer = await rig.connection.request({ op: 'deploy.build', args: { pr: 7 } })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const docker = await readFile(rig.dockerLog, 'utf8')
    assert.match(docker, /image rm sha256:3333/u)
    assert.doesNotMatch(docker, /image rm sha256:2222/u)
    assert.doesNotMatch(docker, /image rm sha256:1111/u)
  } finally {
    await rig.close()
  }
})

void test('deploy.build --target base rebuilds the base image from main', async () => {
  const host = await fakeHost()
  const dockerLog = path.join(host.root, 'docker.log')
  const gitPath = path.join(host.root, 'git')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"ls-remote origin refs/heads/*"*)
    printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\n'
    printf 'bbbbbbbb22222222222222222222222222222222 refs/heads/feat\\n'
    ;;
  *" clone "*)
    for last; do :; done
    mkdir -p "$last"
    ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
echo "$*" >> '${dockerLog}'
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const pending = pendingRollbackPath(host)
    const pendingRecord = `${JSON.stringify({ previous: 'sha256:old', devBefore: 'sha256:old', attempt: 'attempt-1' })}\n`
    await writeFile(pending, pendingRecord)
    const answer = await connection.request({
      op: 'deploy.build',
      args: { target: 'base' },
    })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /^built devockr\/idsh:base from main aaaaaaaa1111/u)
    const docker = await readFile(dockerLog, 'utf8')
    assert.match(
      docker,
      /build --target base --tag devockr\/idsh:base --label idsh\.keep=1 --build-arg NPM_REGISTRY=\S+ --file .*Dockerfile/u,
    )
    // A base build neither compiles nor sweeps, and there is no rollback tag to write.
    assert.doesNotMatch(docker, / run |image ls/u)
    assert.equal(await readFile(path.join(host.root, 'rollback'), 'utf8').catch(() => null), null)
    assert.equal(await readFile(pending, 'utf8'), pendingRecord)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.build refuses an ambiguous source and a fork head', async () => {
  const host = await fakeHost()
  const gitPath = path.join(host.root, 'git')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"refs/heads/*"*) echo 'aaaaaaaa11111111111111111111111111111111 refs/heads/main' ;;
  *"refs/pull/8/head"*) printf 'cccccccc33333333333333333333333333333333 refs/pull/8/head\\n' ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(dockerPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const both = await connection.request({
      op: 'deploy.build',
      args: { pr: 7, sha: 'aaaaaaaa' },
    })
    assert.equal(both.error?.code, 'bad-argument')
    assert.match(JSON.stringify(both.error), /exactly one/u)

    const fork = await connection.request({
      op: 'deploy.build',
      args: { pr: 8 },
    })
    assert.equal(fork.error?.code, 'unavailable')
    assert.match(JSON.stringify(fork.error), /not on an origin branch/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.build takes the tip of an origin branch by sha', async () => {
  const host = await fakeHost()
  const gitPath = path.join(host.root, 'git')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"refs/heads/*"*)
    printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\n'
    printf 'bbbbbbbb22222222222222222222222222222222 refs/heads/feat\\n'
    ;;
  *" clone "*) for last; do :; done; mkdir -p "$last" ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$*" in
  *inspect*) echo 'sha256:prev' ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({
      op: 'deploy.build',
      args: { sha: 'bbbbbbbb' },
    })
    assert.equal(answer.ok, true)
    assert.match(answer.result ?? '', /^built branch feat \(bbbbbbbb/u)
    const rollback = await readFile(path.join(host.root, 'rollback'), 'utf8')
    assert.equal(rollback, 'sha256:prev\n')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a rollback-record write failure is reported without failing the build', async () => {
  const host = await fakeHost()
  const gitPath = path.join(host.root, 'git')
  const dockerPath = path.join(host.root, 'docker')
  const dockerLog = path.join(host.root, 'docker.log')
  await writeFile(
    gitPath,
    `#!/bin/sh
    case "$*" in
    *"refs/heads/*"*)
      printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\n'
      printf 'bbbbbbbb22222222222222222222222222222222 refs/heads/feat\\n'
      ;;
    *" clone "*) for last; do :; done; mkdir -p "$last" ;;
  esac
  `,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
    echo "$*" >> '${dockerLog}'
    case "$1" in
    build) rm -f '${host.root}/rollback'; mkdir -p '${host.root}/rollback' ;;
    inspect) echo 'sha256:prev' ;;
  esac
  `,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({
      op: 'deploy.build',
      args: { sha: 'bbbbbbbb' },
    })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /could not record rollback target/u)
    assert.doesNotMatch(await readFile(dockerLog, 'utf8'), /image ls/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('orphaned build workers for the broker are removed before the next build', async () => {
  const host = await fakeHost()
  const gitPath = path.join(host.root, 'git')
  const dockerPath = path.join(host.root, 'docker')
  const dockerLog = path.join(host.root, 'docker.log')
  const orphan = 'c'.repeat(DIGEST_LENGTH)
  const skipped = 'd'.repeat(DIGEST_LENGTH)
  const uninspectable = 'f'.repeat(DIGEST_LENGTH)
  await writeFile(
    gitPath,
    `#!/bin/sh
  case "$*" in
    *"refs/heads/*"*)
      printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\n'
      printf 'bbbbbbbb22222222222222222222222222222222 refs/heads/feat\\n'
      ;;
    *" clone "*) for last; do :; done; mkdir -p "$last" ;;
  esac
  `,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
  echo "$*" >> '${dockerLog}'
  case "$*" in
    "ps "*) printf '%s\\n' '${orphan}' '${skipped}' '${uninspectable}' ;;
    *"{{.Name}}"*)
      case "$*" in
        *${orphan}*) echo '/idsh-build-worker-test' ;;
        *${skipped}*) echo '/deployment-container' ;;
        *${uninspectable}*) echo 'inspect failed' >&2; exit 1 ;;
      esac
      ;;
    *inspect*) echo 'sha256:prev' ;;
  esac
  `,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.build', args: { sha: 'bbbbbbbb' } })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const docker = await readFile(dockerLog, 'utf8')
    assert.match(
      docker,
      /ps --all --quiet --no-trunc --filter label=idsh\.build-worker=1 --filter label=idsh\.build-owner=[0-9a-f]{64}/u,
    )
    assert.match(docker, new RegExp(`rm --force ${orphan}`, 'u'))
    assert.match(answer.result ?? '', new RegExp(`skipped build-worker candidate ${skipped}`, 'u'))
    assert.match(
      answer.result ?? '',
      new RegExp(`could not inspect candidate build worker ${uninspectable}`, 'u'),
    )
    assert.doesNotMatch(docker, new RegExp(`rm --force ${skipped}`, 'u'))
    assert.doesNotMatch(docker, new RegExp(`rm --force ${uninspectable}`, 'u'))
    assert.match(docker, /inspect --type container --format \{\{\.Name\}\} [0-9a-f]{64}/u)
    assert.match(
      docker,
      /run --rm --cidfile \S+ --label idsh\.build-worker=1 --label idsh\.build-owner=[0-9a-f]{64} --name idsh-build-worker-[0-9a-f-]{36}/u,
    )
    assert.ok(docker.indexOf(`rm --force ${orphan}`) < docker.indexOf('run --rm'))
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a failed build preserves the prior rollback target and its log', async () => {
  const host = await fakeHost()
  const gitPath = path.join(host.root, 'git')
  const dockerPath = path.join(host.root, 'docker')
  const skipped = 'd'.repeat(DIGEST_LENGTH)
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"refs/heads/*"*) echo 'aaaaaaaa11111111111111111111111111111111 refs/heads/main' ;;
  *" clone "*) for last; do :; done; mkdir -p "$last" ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$1" in
  ps) echo '${skipped}' ;;
  inspect)
    case "$*" in
      *"{{.Name}}"*) echo '/not-a-worker' ;;
      *) echo 'sha256:prev' ;;
    esac
    ;;
  build) printf 'boom: the build failed\\n'; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), 'sha256:older\n')
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({
      op: 'deploy.build',
      args: { sha: 'aaaaaaaa' },
    })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /boom/u)
    const rollback = await readFile(path.join(host.root, 'rollback'), 'utf8')
    assert.equal(rollback, 'sha256:older\n')
    const log = await readFile(path.join(host.root, 'build.log'), 'utf8')
    assert.match(log, /boom: the build failed/u)
    assert.match(log, new RegExp(`skipped build-worker candidate ${skipped}`, 'u'))
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a completed build reports a pending-journal cleanup failure', async () => {
  const host = await fakeHost()
  const gitPath = path.join(host.root, 'git')
  const dockerPath = path.join(host.root, 'docker')
  const pending = pendingRollbackPath(host)
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"refs/heads/*"*)
    printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\n'
    printf 'bbbbbbbb22222222222222222222222222222222 refs/heads/feat\\n'
    ;;
  *" clone "*) for last; do :; done; mkdir -p "$last" ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$1" in
  image)
    case "$*" in
      *"{{.Id}}"*) echo 'sha256:dev' ;;
    esac
    ;;
  inspect) echo 'sha256:prev' ;;
  build) rm -f '${pending}'; mkdir -p '${pending}' ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.build', args: { sha: 'bbbbbbbb' } })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /could not clear pending rollback record/u)
    assert.equal((await stat(pending)).isDirectory(), true)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a journal removal failure stops rollback before retagging', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const pendingPath = pendingRollbackPath(host)
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$1" in
  image) rm -f '${pendingPath}'; mkdir -p '${pendingPath}'; echo 'sha256:old' ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  await writeFile(
    pendingPath,
    `${JSON.stringify({ previous: ROLLBACK_TARGET, devBefore: 'sha256:old', attempt: 'attempt-1' })}\n`,
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.rollback', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /rollback-pending/u)
    assert.equal(await readFile(path.join(host.root, 'rollback'), 'utf8'), `${ROLLBACK_TARGET}\n`)
    assert.equal((await stat(pendingPath)).isDirectory(), true)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a pending rollback journal is reconciled before the next build', async () => {
  const host = await fakeHost()
  const gitPath = path.join(host.root, 'git')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"refs/heads/*"*) echo 'aaaaaaaa11111111111111111111111111111111 refs/heads/main' ;;
  *" clone "*) for last; do :; done; mkdir -p "$last" ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$1" in
  image)
    case "$*" in
      *"{{.Id}}"*) echo 'sha256:new' ;;
      *"{{json .Config.Labels}}"*) echo '{"idsh.build-attempt":"attempt-1"}' ;;
    esac
    ;;
  inspect) echo 'sha256:prev' ;;
  build) printf 'boom: the build failed\\n'; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), 'sha256:older\n')
  await writeFile(
    pendingRollbackPath(host),
    `${JSON.stringify({ previous: 'sha256:recovered', devBefore: 'sha256:old', attempt: 'attempt-1' })}\n`,
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({
      op: 'deploy.build',
      args: { sha: 'aaaaaaaa' },
    })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /boom/u)
    const rollback = await readFile(path.join(host.root, 'rollback'), 'utf8')
    assert.equal(rollback, 'sha256:recovered\n')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('an external :dev move is not committed as the journaled build', async () => {
  const host = await fakeHost()
  const gitPath = path.join(host.root, 'git')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"refs/heads/*"*) echo 'aaaaaaaa11111111111111111111111111111111 refs/heads/main' ;;
  *" clone "*) for last; do :; done; mkdir -p "$last" ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$1" in
  image)
    case "$*" in
      *"{{.Id}}"*) echo 'sha256:external' ;;
      *"{{json .Config.Labels}}"*) echo '{}' ;;
    esac
    ;;
  inspect) echo 'sha256:prev' ;;
  build) printf 'boom: the build failed\\n'; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), 'sha256:older\n')
  await writeFile(
    pendingRollbackPath(host),
    `${JSON.stringify({ previous: 'sha256:recovered', devBefore: 'sha256:old', attempt: 'attempt-1' })}\n`,
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({
      op: 'deploy.build',
      args: { sha: 'aaaaaaaa' },
    })
    assert.equal(answer.ok, false)
    assert.equal(await readFile(path.join(host.root, 'rollback'), 'utf8'), 'sha256:older\n')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a pending rollback journal blocks recovery when :dev cannot be inspected', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$1" in
  image) echo 'daemon unavailable' >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), 'sha256:older\n')
  await writeFile(
    pendingRollbackPath(host),
    `${JSON.stringify({ previous: 'sha256:recovered', devBefore: 'sha256:old', attempt: 'attempt-1' })}\n`,
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.rollback', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /daemon unavailable/u)
    assert.equal(await readFile(path.join(host.root, 'rollback'), 'utf8'), 'sha256:older\n')
    assert.match(await readFile(pendingRollbackPath(host), 'utf8'), /sha256:recovered/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a planted build directory is swept at boot', async () => {
  const host = await fakeHost()
  const key = createHash('sha256').update(path.resolve(host.socketPath)).digest('hex').slice(
    0,
    // oxlint-disable-next-line no-magic-numbers -- the broker names a build root by this prefix
    16,
  )
  const junk = path.join(host.root, 'build', key, 'junk')
  await mkdir(junk, { recursive: true })
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
  })
  await broker.close()
  await assert.rejects(stat(junk))
})

void test('two sockets with the same name keep separate build roots', async () => {
  const host = await fakeHost()
  const first = await startBroker({
    socketPath: path.join(host.root, 'sock', 'a', 'host.sock'),
    auditPath: path.join(host.root, 'a.jsonl'),
    logDir: host.logDir,
    procDir: host.procDir,
  })
  try {
    const before = await readdir(path.join(host.root, 'build'))
    assert.equal(before.length, 1)
    const second = await startBroker({
      socketPath: path.join(host.root, 'sock', 'b', 'host.sock'),
      auditPath: path.join(host.root, 'b.jsonl'),
      logDir: host.logDir,
      procDir: host.procDir,
    })
    try {
      const afterBuild = await readdir(path.join(host.root, 'build'))
      assert.equal(afterBuild.length, 2)
      assert.ok(afterBuild.includes(before[0]))
    } finally {
      await second.close()
    }
  } finally {
    await first.close()
  }
})

void test('deploy.rollback retags the recorded image and recreates', async () => {
  const host = await fakeHost()
  const dockerLog = path.join(host.root, 'docker.log')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    `#!/bin/sh
echo "$*" >> '${dockerLog}'
echo "$*"
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), ROLLBACK_TARGET + '\n')
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.rollback', args: {} })
    assert.equal(answer.ok, true)
    assert.match(answer.result ?? '', new RegExp('^rollback queued to ' + ROLLBACK_TARGET, 'u'))
    // The tag and compose are deferred: nothing has happened when the answer arrives.
    const logPath = path.join(host.root, 'compose.log')
    await assert.rejects(readFile(logPath, 'utf8'))
    let log = ''
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100))
      log = await readFile(logPath, 'utf8').catch(() => '')
      if (log.includes('up -d --no-build')) {
        break
      }
    }
    assert.match(
      log,
      /compose -f docker-compose\.yml -f docker-compose\.dev\.yml up -d --no-build/u,
    )
    const docker = await readFile(dockerLog, 'utf8')
    assert.match(docker, new RegExp('tag ' + ROLLBACK_TARGET + ' devockr/idsh:dev', 'u'))
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.rollback without a recorded target is refused', async () => {
  const host = await fakeHost()
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    checkout: host.root,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.rollback', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /no rollback target/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.rollback refuses a rollback file with more than one line', async () => {
  const host = await fakeHost()
  await writeFile(path.join(host.root, 'rollback'), ROLLBACK_TARGET + '\nextra\n')
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    checkout: host.root,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.rollback', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /does not name one image/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a deployment in progress refuses a rollback until it finishes', async () => {
  const host = await fakeHost()
  const dockerLog = path.join(host.root, 'docker.log')
  const dockerPath = path.join(host.root, 'docker')
  const gitPath = path.join(host.root, 'git')
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"refs/heads/*"*) echo 'aaaaaaaa11111111111111111111111111111111 refs/heads/main' ;;
  *" clone "*) for last; do :; done; mkdir -p "$last" ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
echo "$*" >> '${dockerLog}'
case "$1" in
  run) sleep 0.8 ;;
  inspect) echo '${ROLLBACK_TARGET}' ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), ROLLBACK_TARGET + '\n')
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const building = client(host.socketPath)
  const rolling = client(host.socketPath)
  try {
    const build = building.request({
      op: 'deploy.build',
      args: { sha: 'aaaaaaaa' },
    })
    await new Promise(resolve => setTimeout(resolve, 100))
    const refused = await rolling.request({ op: 'deploy.rollback', args: {} })
    assert.equal(refused.ok, false)
    assert.match(JSON.stringify(refused.error), /deployment is in progress/u)
    const mainRefused = await rolling.request({ op: 'deploy.main', args: {} })
    assert.equal(mainRefused.ok, false)
    assert.match(JSON.stringify(mainRefused.error), /deployment is in progress/u)
    const built = await build
    assert.equal(built.ok, true, JSON.stringify(built.error))
    const again = await rolling.request({ op: 'deploy.rollback', args: {} })
    assert.equal(again.ok, true, JSON.stringify(again.error))
    let log = ''
    for (let attempt = 0; attempt < 60; attempt += 1) {
      log = await readFile(dockerLog, 'utf8')
      if (log.includes('tag ' + ROLLBACK_TARGET)) {
        break
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.ok(log.includes('tag ' + ROLLBACK_TARGET))
    assert.ok(
      log.indexOf('build --tag devockr/idsh:dev') < log.indexOf('tag ' + ROLLBACK_TARGET),
      'the build finished before the retried rollback tagged',
    )
  } finally {
    building.close()
    rolling.close()
    await broker.close()
  }
})

void test('a deployment in progress is refused, not queued past its budget', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const gitPath = path.join(host.root, 'git')
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"refs/heads/*"*) echo 'aaaaaaaa11111111111111111111111111111111 refs/heads/main' ;;
  *" clone "*) for last; do :; done; mkdir -p "$last" ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$1" in
  run) sleep 2.5 ;;
  inspect) echo '${ROLLBACK_TARGET}' ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), ROLLBACK_TARGET + '\n')
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const building = client(host.socketPath)
  const rolling = client(host.socketPath)
  try {
    const build = building.request({
      op: 'deploy.build',
      args: { sha: 'aaaaaaaa' },
    })
    await new Promise(resolve => setTimeout(resolve, 50))
    const refused = await rolling.request({ op: 'deploy.rollback', args: {} })
    assert.equal(refused.ok, false)
    assert.match(JSON.stringify(refused.error), /a deployment is in progress/u)
    await build
  } finally {
    building.close()
    rolling.close()
    await broker.close()
  }
})

void test('a build refuses a FIFO where its log belongs', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const gitPath = path.join(host.root, 'git')
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"refs/heads/*"*) echo 'aaaaaaaa11111111111111111111111111111111 refs/heads/main' ;;
  *" clone "*) for last; do :; done; mkdir -p "$last" ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$1" in
  inspect) echo '${ROLLBACK_TARGET}' ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), `${ROLLBACK_TARGET}\n`)
  // A FIFO where the build log belongs: opening it must fail, not hold the deployment.
  execFileSync('mkfifo', [path.join(host.root, 'build.log')])
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const started = Date.now()
    const answer = await connection.request({ op: 'deploy.build', args: { sha: 'aaaaaaaa' } })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /FIFO or socket with no reader/u)
    // The nonblocking open fails immediately, not through the five-second backstop.
    assert.ok(Date.now() - started < FIFO_REFUSAL_MS)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a failed answer leaves no tag behind', async () => {
  const host = await fakeHost()
  const dockerLog = path.join(host.root, 'docker.log')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    `#!/bin/sh
echo "$*" >> '${dockerLog}'
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), ROLLBACK_TARGET + '\n')
  // A directory where the audit file belongs: appending fails even when the tests run as root.
  const auditPath = path.join(host.root, 'audit-directory')
  await mkdir(auditPath)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.rollback', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /audit/u)
  } finally {
    await new Promise(resolve => setTimeout(resolve, FLUSH_MS))
    connection.close()
    await broker.close()
  }
  const docker = await readFile(dockerLog, 'utf8').catch(() => '')
  assert.doesNotMatch(docker, /\btag\b/u)
  await assert.rejects(readFile(path.join(host.root, 'compose.log'), 'utf8'))
})

void test('a failing tag is recorded and no compose runs', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$1" in
  tag) echo 'cannot tag' >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), ROLLBACK_TARGET + '\n')
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.rollback', args: {} })
    assert.equal(answer.ok, true)
    const logPath = path.join(host.root, 'compose.log')
    let log = ''
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100))
      log = await readFile(logPath, 'utf8').catch(() => '')
      if (log.includes('rollback tag failed')) {
        break
      }
    }
    assert.match(log, /rollback tag failed: .*cannot tag/u)
    assert.doesNotMatch(log, /up -d --no-build/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a rollback in flight refuses a build until its work is done', async () => {
  const host = await fakeHost()
  const dockerLog = path.join(host.root, 'docker.log')
  const dockerPath = path.join(host.root, 'docker')
  const gitPath = path.join(host.root, 'git')
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"refs/heads/*"*) echo 'aaaaaaaa11111111111111111111111111111111 refs/heads/main' ;;
  *" clone "*) for last; do :; done; mkdir -p "$last" ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
echo "$*" >> '${dockerLog}'
case "$*" in
  *"--format status="*) echo 'status=running health=healthy' ;;
  inspect*) echo '${ROLLBACK_TARGET}' ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), ROLLBACK_TARGET + '\n')
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const rolling = client(host.socketPath)
  const building = client(host.socketPath)
  try {
    const rolled = await rolling.request({ op: 'deploy.rollback', args: {} })
    assert.equal(rolled.ok, true, JSON.stringify(rolled.error))
    // The deferred tag and compose are still running: a build must be refused, not queued.
    const refused = await building.request({
      op: 'deploy.build',
      args: { sha: 'aaaaaaaa' },
    })
    assert.equal(refused.ok, false)
    assert.match(JSON.stringify(refused.error), /deployment is in progress/u)
    await waitFor(async () => {
      const built = await building.request({
        op: 'deploy.build',
        args: { sha: 'aaaaaaaa' },
      })
      return built.ok
    })
    const log = await readFile(dockerLog, 'utf8')
    assert.ok(log.includes('tag ' + ROLLBACK_TARGET))
    assert.ok(
      log.indexOf('tag ' + ROLLBACK_TARGET) < log.indexOf('build --tag devockr/idsh:dev'),
      'the rollback tagged before the retried build rebuilt',
    )
  } finally {
    rolling.close()
    building.close()
    await broker.close()
  }
})

void test('a lost answer leaves one audit line and the work still runs', async () => {
  const host = await fakeHost()
  const dockerLog = path.join(host.root, 'docker.log')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    `#!/bin/sh
echo "$*" >> '${dockerLog}'
echo "$*"
case "$1" in
  image) sleep 0.3 ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  await writeFile(path.join(host.root, 'rollback'), ROLLBACK_TARGET + '\n')
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
  })
  const socket = net.connect(host.socketPath)
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve())
      socket.once('error', reject)
    })
    socket.write(JSON.stringify({ op: 'deploy.rollback', args: {} }) + '\n')
    // The broker is inside the read-only inspect; the caller goes away before the answer.
    await new Promise(resolve => setTimeout(resolve, 50))
    socket.destroy()
    const logPath = path.join(host.root, 'compose.log')
    let composed = false
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100))
      const log = await readFile(logPath, 'utf8').catch(() => '')
      if (log.includes('up -d --no-build')) {
        composed = true
        break
      }
    }
    assert.ok(composed, 'the deferred compose still runs')
    const auditText = await readFile(host.auditPath, 'utf8')
    const audit = auditText
      .trim()
      .split('\n')
      .filter(line => line !== '')
    assert.equal(audit.length, 1, audit.join('\n'))
    assert.match(audit[0] ?? '', /"op":"deploy\.rollback"/u)
    assert.match(audit[0] ?? '', /"ok":true/u)
    const docker = await readFile(dockerLog, 'utf8')
    assert.match(docker, new RegExp('tag ' + ROLLBACK_TARGET, 'u'))
  } finally {
    socket.destroy()
    await broker.close()
  }
})

void test('deploy.main builds main and recreates from it', async () => {
  const host = await fakeHost()
  const dockerLog = path.join(host.root, 'docker.log')
  const dockerPath = path.join(host.root, 'docker')
  const gitPath = path.join(host.root, 'git')
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"refs/heads/*"*) echo 'aaaaaaaa11111111111111111111111111111111 refs/heads/main' ;;
  *" clone "*) for last; do :; done; mkdir -p "$last" ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
echo "$*" >> '${dockerLog}'
case "$1" in
  image)
    case "$2" in
      ls) printf 'sha256:old1\\nsha256:old2\\n${ROLLBACK_TARGET}\\nsha256:new\\n' ;;
      inspect)
        case "$5" in
          devockr/idsh:dev) echo "sha256:new" ;;
          *) echo "sha256:unrelated" ;;
        esac ;;
      rm) echo "removed $3" ;;
    esac ;;
  inspect) echo '${ROLLBACK_TARGET}' ;;
  compose) echo "$*" ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.main', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(
      answer.result ?? '',
      /^built main \(aaaaaaaa1[0-9a-f]*\) as devockr\/idsh:dev; recreating/u,
    )
    // The acknowledgement is written before the deferred work runs: no log yet.
    const logPath = path.join(host.root, 'compose.log')
    await assert.rejects(readFile(logPath, 'utf8'))
    let log = ''
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 100))
      log = await readFile(logPath, 'utf8').catch(() => '')
      if (log.includes('up -d --no-build')) {
        break
      }
    }
    assert.match(
      log,
      /compose -f docker-compose\.yml -f docker-compose\.dev\.yml up -d --no-build/u,
    )
    const docker = await readFile(dockerLog, 'utf8')
    assert.match(docker, /build --tag devockr\/idsh:dev --label idsh\.keep=1/u)
    // The build retires the labelled images it made unnecessary: neither the new image nor the
    // recorded target is removed.
    assert.match(docker, /image ls --quiet --no-trunc --filter label=idsh\.keep=1/u)
    assert.match(docker, /image rm sha256:old1/u)
    assert.match(docker, /image rm sha256:old2/u)
    // The recorded target is kept even though it carries the label, and so is the new image.
    assert.doesNotMatch(docker, new RegExp(`image rm ${ROLLBACK_TARGET}`, 'u'))
    assert.doesNotMatch(docker, /image rm sha256:new/u)
    const rollback = await readFile(path.join(host.root, 'rollback'), 'utf8')
    assert.equal(rollback, ROLLBACK_TARGET + '\n')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('net.status reads the ip tables it is asked for', async () => {
  const host = await fakeHost()
  const ipPath = path.join(host.root, 'ip')
  await writeFile(
    ipPath,
    `#!/bin/sh
echo "ip $*"
`,
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    ipPath,
  })
  const connection = client(host.socketPath)
  try {
    const all = await connection.request({ op: 'net.status', args: {} })
    assert.equal(all.ok, true)
    assert.match(
      all.result ?? '',
      /## addr\nip -br addr\n## route \(ipv4\)\nip -4 -br route\n## route \(ipv6\)\nip -6 -br route\n## neigh\nip -br neigh/u,
    )

    const route = await connection.request({
      op: 'net.status',
      args: { what: 'route' },
    })
    assert.equal(route.ok, true)
    assert.equal(route.result, '## route (ipv4)\nip -4 -br route\n## route (ipv6)\nip -6 -br route')

    // An unknown string must not widen to "all": the published enum is the contract.
    const unknown = await connection.request({
      op: 'net.status',
      args: { what: 'routes' },
    })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.error?.code, 'bad-argument')
    assert.match(JSON.stringify(unknown.error), /what must be one of/u)

    const notString = await connection.request({
      op: 'net.status',
      args: { what: 3 },
    })
    assert.equal(notString.ok, false)
    assert.equal(notString.error?.code, 'bad-argument')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('net.sockets reads the ss tables it is asked for', async () => {
  const host = await fakeHost()
  const ssPath = path.join(host.root, 'ss')
  await writeFile(
    ssPath,
    `#!/bin/sh
echo "ss $*"
`,
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    ssPath,
  })
  const connection = client(host.socketPath)
  try {
    const all = await connection.request({ op: 'net.sockets', args: {} })
    assert.equal(all.ok, true)
    assert.match(all.result ?? '', /## listen\nss -tulpn\n## connections\nss -tunp/u)

    const listen = await connection.request({
      op: 'net.sockets',
      args: { what: 'listen' },
    })
    assert.equal(listen.result, '## listen\nss -tulpn')

    const connections = await connection.request({
      op: 'net.sockets',
      args: { what: 'connections' },
    })
    assert.equal(connections.result, '## connections\nss -tunp')

    const refused = await connection.request({
      op: 'net.sockets',
      args: { what: 'sockets' },
    })
    assert.equal(refused.ok, false)
    assert.equal(refused.error?.code, 'bad-argument')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('broker.status reports the broker it is asked', async () => {
  const host = await fakeHost()
  const checkout = path.join(host.root, 'checkout')
  await mkdir(path.join(checkout, 'packages', 'host-broker'), {
    recursive: true,
  })
  await writeFile(
    path.join(checkout, 'packages', 'host-broker', 'package.json'),
    '{"name":"@idsh/host-broker"}\n',
  )
  const version = (
    JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
      version?: string
    }
  ).version
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    now: () => FIXED_NOW,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'broker.status', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const fields = new Map(
      (answer.result ?? '').split('\n').map(line => {
        const at = line.indexOf('=')
        return [line.slice(0, at), line.slice(at + 1)] as const
      }),
    )
    assert.equal(fields.get('version'), version)
    assert.equal(fields.get('pid'), String(process.pid))
    assert.equal(fields.get('started'), new Date(FIXED_NOW).toISOString())
    assert.equal(fields.get('socket'), host.socketPath)
    assert.equal(fields.get('audit'), host.auditPath)
    assert.equal(fields.get('checkout'), checkout)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('broker.update runs the checkout steps and stops', async () => {
  const host = await fakeHost()
  const gitLog = path.join(host.root, 'git.log')
  const pnpmLog = path.join(host.root, 'pnpm.log')
  const gitPath = path.join(host.root, 'git')
  const pnpmPath = path.join(host.root, 'pnpm')
  await writeFile(
    gitPath,
    `#!/bin/sh
echo "$PWD $*" >> '${gitLog}'
`,
    { mode: 0o755 },
  )
  await writeFile(
    pnpmPath,
    `#!/bin/sh
echo "$PWD $*" >> '${pnpmLog}'
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(path.join(checkout, 'packages', 'host-broker'), {
    recursive: true,
  })
  await writeFile(
    path.join(checkout, 'packages', 'host-broker', 'package.json'),
    '{"name":"@idsh/host-broker"}\n',
  )
  let stopped = 0
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    gitPath,
    pnpmPath,
    checkout,
    entryPath: path.join(checkout, 'packages', 'host-broker', 'lib', 'cli.js'),
    stop: () => {
      stopped += 1
    },
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'broker.update', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /^updated from checkout/u)
    assert.match(await readFile(gitLog, 'utf8'), /checkout pull --ff-only$/mu)
    const pnpm = await readFile(pnpmLog, 'utf8')
    assert.match(pnpm, /checkout install --frozen-lockfile/u)
    assert.match(pnpm, /checkout --filter @idsh\/host-broker build/u)
    assert.ok(
      pnpm.indexOf('install --frozen-lockfile') < pnpm.indexOf('--filter @idsh/host-broker build'),
      'install must come before the build',
    )
    await new Promise(resolve => setTimeout(resolve, FLUSH_MS))
    assert.equal(stopped, 1)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('broker.update follows a checkout reached through a symlink', async () => {
  const host = await fakeHost()
  const gitLog = path.join(host.root, 'git.log')
  const gitPath = path.join(host.root, 'git')
  await writeFile(
    gitPath,
    `#!/bin/sh
echo "$PWD $*" >> '${gitLog}'
`,
    { mode: 0o755 },
  )
  const real = path.join(host.root, 'checkout')
  // The entry itself has to exist: a path that does not resolve falls back to `path.resolve`, and
  // then the test would prove only the checkout half of the comparison.
  const entryPath = path.join(real, 'packages', 'host-broker', 'lib', 'cli.js')
  await mkdir(path.dirname(entryPath), { recursive: true })
  await writeFile(entryPath, '\n')
  // The deployment's checkout is reached through a symlink; the process resolves to the real tree.
  const linked = path.join(host.root, 'linked')
  await symlink(real, linked, 'dir')
  let stopped = 0
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    gitPath,
    pnpmPath: gitPath,
    checkout: linked,
    entryPath,
    stop: () => {
      stopped += 1
    },
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'broker.update', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /^updated from checkout/u)
    assert.match(await readFile(gitLog, 'utf8'), /pull --ff-only$/mu)
    await new Promise(resolve => setTimeout(resolve, FLUSH_MS))
    assert.equal(stopped, 1)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('broker.update follows a dangling entry link into the checkout', async () => {
  const host = await fakeHost()
  const gitLog = path.join(host.root, 'git.log')
  const gitPath = path.join(host.root, 'git')
  await writeFile(
    gitPath,
    `#!/bin/sh
echo "$PWD $*" >> '${gitLog}'
`,
    { mode: 0o755 },
  )
  const real = path.join(host.root, 'checkout')
  const target = path.join(real, 'packages', 'host-broker', 'lib', 'cli.js')
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, '\n')
  // A `link:` install outside the checkout points in; the target is then removed, so the link is
  // what names the tree rather than what it points at.
  const entryPath = path.join(host.root, 'installed', 'cli.js')
  await mkdir(path.dirname(entryPath), { recursive: true })
  await symlink(target, entryPath, 'file')
  await rm(target)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    gitPath,
    pnpmPath: gitPath,
    checkout: real,
    entryPath,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'broker.update', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /^updated from checkout/u)
    assert.match(await readFile(gitLog, 'utf8'), /pull --ff-only$/mu)
  } finally {
    connection.close()
    await broker.close()
  }
})

// Two shapes of "the thing the broker runs from is gone": the file alone, and the directory that
// held it. The first needs one ancestor lookup, the second two, so both are pinned through one body.
for (const [gone, remove] of [
  ['the entry is gone', (entryPath: string): Promise<void> => rm(entryPath)],
  [
    'the entry directory is gone',
    (entryPath: string): Promise<void> => rm(path.dirname(entryPath), { recursive: true }),
  ],
] as const) {
  void test(`broker.update resolves a symlinked checkout when ${gone}`, async () => {
    const host = await fakeHost()
    const gitLog = path.join(host.root, 'git.log')
    const gitPath = path.join(host.root, 'git')
    await writeFile(
      gitPath,
      `#!/bin/sh
echo "$PWD $*" >> '${gitLog}'
`,
      { mode: 0o755 },
    )
    const real = path.join(host.root, 'checkout')
    await mkdir(real, { recursive: true })
    const linked = path.join(host.root, 'linked')
    await symlink(real, linked, 'dir')
    // Named through the symlink on purpose: once the target is gone, a lexical `path.resolve` of
    // this name cannot be placed in the real tree, which is what makes the ancestor walk the way
    // back.
    const entryPath = path.join(linked, 'packages', 'host-broker', 'lib', 'cli.js')
    await mkdir(path.dirname(entryPath), { recursive: true })
    await writeFile(entryPath, '\n')
    // Removed after the broker started from it, the way a rebuild that cleaned `lib/` leaves it.
    await remove(entryPath)
    const broker = await startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
      gitPath,
      pnpmPath: gitPath,
      checkout: real,
      entryPath,
    })
    const connection = client(host.socketPath)
    try {
      const answer = await connection.request({ op: 'broker.update', args: {} })
      assert.equal(answer.ok, true, JSON.stringify(answer.error))
      assert.match(answer.result ?? '', /^updated from checkout/u)
      assert.match(await readFile(gitLog, 'utf8'), /pull --ff-only$/mu)
    } finally {
      connection.close()
      await broker.close()
    }
  })
}

void test('broker.update reads a relative link target through the real directory', async () => {
  const host = await fakeHost()
  const gitLog = path.join(host.root, 'git.log')
  const gitPath = path.join(host.root, 'git')
  await writeFile(
    gitPath,
    `#!/bin/sh
echo "$PWD $*" >> '${gitLog}'
`,
    { mode: 0o755 },
  )
  const real = path.join(host.root, 'checkout')
  const target = path.join(real, 'packages', 'host-broker', 'lib', 'cli.js')
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, '\n')
  // The link lives under a directory reached through a symlink of its own, and points at its target
  // relatively. The alias sits at a *different depth* than its target on purpose: at equal depth
  // both spellings walk up to the same place, and the test would pass with a lexical parent.
  const aliasTarget = path.join(host.root, 'installed', 'deep', 'dir')
  await mkdir(aliasTarget, { recursive: true })
  const aliasParent = path.join(host.root, 'alias')
  await symlink(aliasTarget, aliasParent, 'dir')
  const entryPath = path.join(aliasParent, 'cli.js')
  // From the real directory (`installed/deep/dir`) the checkout is four levels up; from the lexical
  // one (`alias`) the same spelling points outside the tree.
  await symlink('../../../checkout/packages/host-broker/lib/cli.js', entryPath, 'file')
  await rm(target)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    gitPath,
    pnpmPath: gitPath,
    checkout: real,
    entryPath,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'broker.update', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /^updated from checkout/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('broker.update treats a directory whose name starts with dots as inside', async () => {
  const host = await fakeHost()
  const gitLog = path.join(host.root, 'git.log')
  const gitPath = path.join(host.root, 'git')
  await writeFile(
    gitPath,
    `#!/bin/sh
echo "$PWD $*" >> '${gitLog}'
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  // `..build` is a child of the checkout; only `..` itself is outside, not a name that starts
  // with the same two characters.
  const entryPath = path.join(checkout, '..build', 'lib', 'cli.js')
  await mkdir(path.dirname(entryPath), { recursive: true })
  await writeFile(entryPath, '\n')
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    gitPath,
    pnpmPath: gitPath,
    checkout,
    entryPath,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'broker.update', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /^updated from checkout/u)
    assert.match(await readFile(gitLog, 'utf8'), /pull --ff-only$/mu)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('broker.update follows an entry reached through a symlink', async () => {
  const host = await fakeHost()
  const gitLog = path.join(host.root, 'git.log')
  const gitPath = path.join(host.root, 'git')
  await writeFile(
    gitPath,
    `#!/bin/sh
echo "$PWD $*" >> '${gitLog}'
`,
    { mode: 0o755 },
  )
  const real = path.join(host.root, 'checkout')
  const entryPath = path.join(real, 'packages', 'host-broker', 'lib', 'cli.js')
  await mkdir(path.dirname(entryPath), { recursive: true })
  await writeFile(entryPath, '\n')
  // The other direction: the checkout is the real path and the process was started through a
  // `link:`-style install, so the entry is what needs resolving.
  const linked = path.join(host.root, 'node_modules', '@idsh', 'host-broker')
  await mkdir(path.dirname(linked), { recursive: true })
  await symlink(path.join(real, 'packages', 'host-broker'), linked, 'dir')
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    gitPath,
    pnpmPath: gitPath,
    checkout: real,
    entryPath: path.join(linked, 'lib', 'cli.js'),
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'broker.update', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /^updated from checkout/u)
    assert.match(await readFile(gitLog, 'utf8'), /pull --ff-only$/mu)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a failed broker.update answers the failure and keeps running', async () => {
  const host = await fakeHost()
  const gitPath = path.join(host.root, 'git')
  const pnpmPath = path.join(host.root, 'pnpm')
  await writeFile(gitPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  await writeFile(
    pnpmPath,
    `#!/bin/sh
case "$*" in
  *install*) echo 'registry down' >&2; exit 1 ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(path.join(checkout, 'packages', 'host-broker'), {
    recursive: true,
  })
  await writeFile(
    path.join(checkout, 'packages', 'host-broker', 'package.json'),
    '{"name":"@idsh/host-broker"}\n',
  )
  let stopped = 0
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    gitPath,
    pnpmPath,
    checkout,
    entryPath: path.join(checkout, 'packages', 'host-broker', 'lib', 'cli.js'),
    stop: () => {
      stopped += 1
    },
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'broker.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /registry down/u)
    await new Promise(resolve => setTimeout(resolve, FLUSH_MS))
    assert.equal(stopped, 0)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('broker.update without a checkout uses the published package', async () => {
  const host = await fakeHost()
  const npmLog = path.join(host.root, 'npm.log')
  const npmPath = path.join(host.root, 'npm')
  await writeFile(
    npmPath,
    `#!/bin/sh
echo "$*" >> '${npmLog}'
`,
    { mode: 0o755 },
  )
  const prefix = path.join(host.root, 'prefix')
  await mkdir(path.join(prefix, 'bin'), { recursive: true })
  // A checkout is present, but the broker runs from <prefix>/bin: the comparison decides.
  const checkout = path.join(host.root, 'checkout')
  await mkdir(path.join(checkout, 'packages', 'host-broker'), {
    recursive: true,
  })
  await writeFile(
    path.join(checkout, 'packages', 'host-broker', 'package.json'),
    '{"name":"@idsh/host-broker"}',
  )
  let stopped = 0
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    npmPath,
    checkout,
    entryPath: path.join(prefix, 'bin', 'idsh-host'),
    stop: () => {
      stopped += 1
    },
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'broker.update', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /^updated from npm/u)
    const npmText = await readFile(npmLog, 'utf8')
    const npm = npmText.trim()
    assert.equal(npm, `install --global --prefix ${prefix} @idsh/host-broker@latest`)
    await new Promise(resolve => setTimeout(resolve, FLUSH_MS))
    assert.equal(stopped, 1)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('a deployment in flight refuses a broker update', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const pnpmPath = path.join(host.root, 'pnpm')
  const pnpmLog = path.join(host.root, 'pnpm.log')
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$*" in
  *"--format status="*) echo 'status=running health=healthy' ;;
  inspect*) echo 'sha256:pre vious' ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    pnpmPath,
    `#!/bin/sh
echo "$*" >> '${pnpmLog}'
`,
    { mode: 0o755 },
  )
  const gitPath = path.join(host.root, 'git')
  await writeFile(gitPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const checkout = path.join(host.root, 'checkout')
  await mkdir(path.join(checkout, 'packages', 'host-broker'), {
    recursive: true,
  })
  await writeFile(
    path.join(checkout, 'packages', 'host-broker', 'package.json'),
    '{"name":"@idsh/host-broker"}\n',
  )
  let stopped = 0
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    pnpmPath,
    checkout,
    entryPath: path.join(checkout, 'packages', 'host-broker', 'lib', 'cli.js'),
    stop: () => {
      stopped += 1
    },
  })
  const deployment = client(host.socketPath)
  const admin = client(host.socketPath)
  try {
    const recreate = await deployment.request({
      op: 'deploy.recreate',
      args: {},
    })
    assert.equal(recreate.ok, true, JSON.stringify(recreate.error))
    // The recreate's compose is still running: the update must be refused, not queued.
    const refused = await admin.request({ op: 'broker.update', args: {} })
    assert.equal(refused.ok, false)
    assert.match(JSON.stringify(refused.error), /deployment is in progress/u)
    await waitFor(async () => {
      const allowed = await admin.request({ op: 'broker.update', args: {} })
      return allowed.ok
    })
    await waitFor(async () => stopped >= 1)
    assert.equal(stopped, 1)
  } finally {
    deployment.close()
    admin.close()
    await broker.close()
  }
})

void test('an update drains the request in flight before it stops', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const gitPath = path.join(host.root, 'git')
  const pnpmPath = path.join(host.root, 'pnpm')
  await writeFile(
    dockerPath,
    `#!/bin/sh
case "$1" in
  logs) sleep 1 ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(gitPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  await writeFile(pnpmPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const checkout = path.join(host.root, 'checkout')
  await mkdir(path.join(checkout, 'packages', 'host-broker'), {
    recursive: true,
  })
  await writeFile(
    path.join(checkout, 'packages', 'host-broker', 'package.json'),
    '{"name":"@idsh/host-broker"}\n',
  )
  await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    pnpmPath,
    checkout,
    entryPath: path.join(checkout, 'packages', 'host-broker', 'lib', 'cli.js'),
  })
  const slow = client(host.socketPath)
  const admin = client(host.socketPath)
  try {
    // One connection is inside a slow answer when the update is answered on another.
    const pending = slow.request({ op: 'deploy.log', args: { lines: 5 } })
    await new Promise(resolve => setTimeout(resolve, 100))
    const updated = await admin.request({ op: 'broker.update', args: {} })
    assert.equal(updated.ok, true, JSON.stringify(updated.error))
    const slowAnswer = await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => {
          reject(new Error('the slow answer was lost'))
        }, 3600)
      }),
    ])
    assert.equal(slowAnswer.ok, true, JSON.stringify(slowAnswer.error))

    // The shutdown destroys the sockets and unlinks the path once the slow answer is done.
    let gone = false
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const present = await stat(host.socketPath).then(
        () => true,
        () => false,
      )
      if (!present) {
        gone = true
        break
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.ok(gone, 'the socket stays after the shutdown')

    const auditText = await readFile(host.auditPath, 'utf8')
    const lines = auditText.trim().split('\n')
    assert.equal(lines.length, 2, auditText)
    // The update answers first; the slow request's line follows once it is drained.
    assert.ok(
      lines.some(line => /"op":"deploy\.log".*"ok":true/u.test(line)),
      auditText,
    )
    assert.ok(
      lines.some(line => /"op":"broker\.update".*"ok":true/u.test(line)),
      auditText,
    )
  } finally {
    slow.close()
    admin.close()
  }
})

void test('broker.update derives the prefix from a package path', async () => {
  const host = await fakeHost()
  const npmLog = path.join(host.root, 'npm.log')
  const npmPath = path.join(host.root, 'npm')
  await writeFile(
    npmPath,
    `#!/bin/sh
echo "$*" >> '${npmLog}'
`,
    { mode: 0o755 },
  )
  const prefix = path.join(host.root, 'prefix')
  let stopped = 0
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    npmPath,
    entryPath: path.join(prefix, 'lib', 'node_modules', '@idsh', 'host-broker', 'lib', 'cli.js'),
    stop: () => {
      stopped += 1
    },
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'broker.update', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const npmText = await readFile(npmLog, 'utf8')
    assert.equal(npmText.trim(), `install --global --prefix ${prefix} @idsh/host-broker@latest`)
    await new Promise(resolve => setTimeout(resolve, FLUSH_MS))
    assert.equal(stopped, 1)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('broker.update refuses an entry it cannot place in a prefix', async () => {
  const host = await fakeHost()
  const npmLog = path.join(host.root, 'npm.log')
  const npmPath = path.join(host.root, 'npm')
  await writeFile(
    npmPath,
    `#!/bin/sh
echo "$*" >> '${npmLog}'
`,
    { mode: 0o755 },
  )
  let stopped = 0
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    npmPath,
    // Neither <prefix>/bin/ nor <prefix>/lib/node_modules/: no prefix to install into.
    entryPath: path.join(host.root, 'opt', 'odd', 'cli.js'),
    stop: () => {
      stopped += 1
    },
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'broker.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /cannot tell which npm prefix/u)
    await assert.rejects(readFile(npmLog, 'utf8'))
    await new Promise(resolve => setTimeout(resolve, FLUSH_MS))
    assert.equal(stopped, 0)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('proc.list reads the process table, biggest resident set first', async () => {
  const host = await fakeHost()
  const procDir = path.join(host.root, 'proc')
  for (const pid of [
    '10',
    '20',
    '30',
    '40',
    '50',
    '60',
    '61',
    '41',
    '42',
    '44',
    '45',
    '46',
    '47',
  ]) {
    await mkdir(path.join(procDir, pid), { recursive: true })
  }
  const procStat = (pid: string, comm: string, state: string, ppid: number) =>
    `${pid} (${comm}) ${state} ${ppid} 1 1 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0
`
  // A process that exited between its stat and its status: skipped, not an error.
  await writeFile(path.join(procDir, '30', 'stat'), procStat('30', 'gone', 'S', 1))
  await writeFile(path.join(procDir, '10', 'stat'), procStat('10', 'small', 'S', 1))
  await writeFile(path.join(procDir, '10', 'status'), 'VmRSS:\t  1200 kB\n')
  await writeFile(path.join(procDir, '20', 'stat'), procStat('20', 'big one', 'R', 1))
  await writeFile(path.join(procDir, '20', 'status'), 'VmRSS:\t  4096 kB\n')
  // A comm with an inner ')' proves the parse uses the last one: 'sd) pam' survives.
  await writeFile(
    path.join(procDir, '40', 'stat'),
    '40 (sd) pam) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n',
  )
  await writeFile(path.join(procDir, '40', 'status'), 'VmRSS:\t  10 kB\n')
  // A comm cannot forge a row: control characters become spaces.
  await writeFile(
    path.join(procDir, '50', 'stat'),
    procStat('50', 'evil\n   1       1 S      9999 spoofed', 'S', 1),
  )
  await writeFile(path.join(procDir, '50', 'status'), 'VmRSS:\t  5 kB\n')
  // Equal resident sets are ordered by pid.
  for (const pid of ['60', '61']) {
    await writeFile(path.join(procDir, pid, 'stat'), procStat(pid, 'same', 'S', 1))
    await writeFile(path.join(procDir, pid, 'status'), 'VmRSS:\t  500 kB\n')
  }
  // A stat with nothing after the comm, and a non-numeric parent: both rows are dropped.
  await writeFile(path.join(procDir, '41', 'stat'), '41 (empty)')
  await writeFile(path.join(procDir, '41', 'status'), 'VmRSS:\t  3 kB\n')
  await writeFile(path.join(procDir, '42', 'stat'), '42 (badppid) S xx 1 0')
  await writeFile(path.join(procDir, '42', 'status'), 'VmRSS:\t  4 kB\n')
  // A line separator (U+2028) folds to a space too: a renderer would draw it as a line break.
  await writeFile(path.join(procDir, '45', 'stat'), procStat('45', 'line\u2028sep', 'S', 1))
  await writeFile(path.join(procDir, '45', 'status'), 'VmRSS:\t  9 kB\n')
  // A paragraph separator (U+2029) folds as well.
  await writeFile(path.join(procDir, '46', 'stat'), procStat('46', 'para\u2029sep', 'S', 1))
  await writeFile(path.join(procDir, '46', 'status'), 'VmRSS:\t  7 kB\n')
  // Format controls (Cf) are kept on purpose: ZWJ is one, and emoji names depend on it.
  await writeFile(path.join(procDir, '47', 'stat'), procStat('47', 'a\u200Db', 'S', 1))
  await writeFile(path.join(procDir, '47', 'status'), 'VmRSS:\t  6 kB\n')
  // A printable Unicode name keeps its characters; only control characters are replaced.
  await writeFile(path.join(procDir, '44', 'stat'), procStat('44', '中文', 'S', 1))
  await writeFile(path.join(procDir, '44', 'status'), 'VmRSS:\t  8 kB\n')
  // A directory whose name is not a pid has a valid stat: only the filter can exclude it.
  await mkdir(path.join(procDir, 'not-a-pid'), { recursive: true })
  await writeFile(path.join(procDir, 'not-a-pid', 'stat'), procStat('1', 'nope', 'S', 1))
  await writeFile(path.join(procDir, 'not-a-pid', 'status'), 'VmRSS:\t  7 kB\n')
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'proc.list', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const lines = (answer.result ?? '').split('\n')
    // Byte-for-byte, because a whitespace-tolerant match hides a column that is off by one.
    assert.equal(lines[0], '    pid    ppid s    rssKiB comm')
    // Exact rows: a whitespace-tolerant match would let the whole table drift.
    assert.equal(lines[1], '     20       1 R      4096 big one')
    assert.equal(lines[2], '     10       1 S      1200 small')
    assert.equal(lines[3], '     60       1 S       500 same')
    assert.equal(lines[4], '     61       1 S       500 same')
    // The closing paren survives, and the newline in comm became a space.
    assert.equal(lines[5], '     40       1 S        10 sd) pam')
    assert.equal(lines[6], '     45       1 S         9 line sep')
    assert.equal(lines[7], '     44       1 S         8 中文')
    assert.equal(lines[8], '     46       1 S         7 para sep')
    // U+200D (ZWJ) survives: format controls are a deliberate pass-through.
    assert.equal(lines[9], '     47       1 S         6 a\u200Db')
    assert.equal(lines[10], '     50       1 S         5 evil    1       1 S      9999 spoofed')
    assert.equal(
      lines.length,
      // oxlint-disable-next-line no-magic-numbers -- the fixture below has this many rows
      11,
    )
    assert.ok(lines.every(line => !line.includes('nope')))

    // Two calls answer the same bytes, ties included.
    const again = await connection.request({ op: 'proc.list', args: {} })
    assert.equal(again.result, answer.result)

    const one = await connection.request({
      op: 'proc.list',
      args: { lines: 1 },
    })
    assert.equal((one.result ?? '').split('\n').length, 2)

    for (const lineCount of [0, MAX_PROC_LINES + 1]) {
      const refused = await connection.request({
        op: 'proc.list',
        args: { lines: lineCount },
      })
      assert.equal(refused.ok, false)
      assert.equal(refused.error?.code, 'bad-argument')
    }
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('proc.list defaults to twenty rows', async () => {
  const host = await fakeHost()
  const procDir = path.join(host.root, 'proc')
  for (let pid = 1; pid <= 30; pid += 1) {
    const dir = path.join(procDir, String(pid))
    await mkdir(dir, { recursive: true })
    await writeFile(
      path.join(dir, 'stat'),
      `${String(pid)} (p) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0\n`,
    )
    await writeFile(path.join(dir, 'status'), 'VmRSS:\t  1 kB\n')
  }
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'proc.list', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    // A header and twenty rows: the documented default, not "as many as fit".
    assert.equal((answer.result ?? '').split('\n').length, DEFAULT_PROC_LINES + 1)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('proc.list answers unavailable when /proc is not readable', async () => {
  const host = await fakeHost()
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: path.join(host.root, 'missing-proc'),
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'proc.list', args: {} })
    assert.equal(answer.ok, false)
    assert.equal(answer.error?.code, 'unavailable')
  } finally {
    connection.close()
    await broker.close()
  }
})

/**
 * Runs `work` with sentinel UID/GID values in the environment, so an inherited value cannot pass
 * for one.
 */
async function withAmbientUid<T>(work: () => Promise<T>): Promise<T> {
  const previous = {
    uid: process.env['UID'],
    gid: process.env['GID'],
  }
  process.env['UID'] = 'ambient-uid'
  process.env['GID'] = 'ambient-gid'
  try {
    return await work()
  } finally {
    for (const [name, value] of [
      ['UID', previous.uid],
      ['GID', previous.gid],
    ] as const) {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
  }
}

interface GcbRig {
  host: FakeHost
  connection: ReturnType<typeof client>
  /** Every docker invocation the fake recorded, one per line. */
  calls(): Promise<string>
  /** The pin file, when the rig also configured the host half. */
  pinFile?: string
  /** The pid file and staged export, when the rig also configured the host half. */
  pidFile?: string
  stagedFile?: string
  close(): Promise<void>
}

/** A broker configured for `gcb.update`, with a fake docker whose arms a test can replace. */
async function gcbRig(
  stub: {
    services?: string
    images?: string
    config?: string
    build?: string
    up?: string
    ps?: string
    inspect?: string
    probe?: string
    /** How the staged-client executable check ends; defaults to `exit 1` (absent). */
    staged?: string
    /** How many compose files to configure; more than one exercises the base-plus-overlay form. */
    files?: number
    /** Configure the host half too, so a failure can be checked against its pin. */
    host?: boolean
    /** The client image to configure; its build can fail through `clientBuild`. */
    clientImage?: string
    clientBuild?: string
    /** What the running service's image id is read as, for the restore path. */
    previousImage?: string
    /** How the running dsh container's socket-mount inspect answers; defaults to `true []`. */
    dshMounts?: string
    /** Compose and dsh name the same socket directory through a symlink and its real path. */
    aliasSocket?: boolean
    /** How the restore's `docker tag` ends, e.g. `exit 1` to make the restore fail. */
    tag?: string
    /** How the update checkout ends; e.g. a sleep slower than `execTimeoutMs`. */
    checkout?: string
    /** Default per-command timeout; defaults to the broker's own default. */
    execTimeoutMs?: number
  } = {},
): Promise<GcbRig> {
  const host = await fakeHost()
  if (stub.aliasSocket === true) {
    const real = path.join(host.root, 'real-socket')
    const link = path.join(host.root, 'alias-socket')
    await mkdir(real)
    await symlink(real, link)
    stub.config = `echo '${JSON.stringify({ services: { gcb: { volumes: [{ type: 'bind', source: link, target: '/run/git-broker' }] } } })}'`
    stub.dshMounts = `echo 'true ${JSON.stringify([{ Type: 'bind', Source: real, Destination: '/run/git-broker' }])}'`
  }
  const recorded = path.join(host.root, 'calls.log')
  const replaced = path.join(host.root, 'replaced')
  const dockerPath = path.join(host.root, 'docker')
  const arm = (name: string, body: string | undefined, fallback: string): string =>
    `  *"${name}"*) ${body ?? fallback} ;;`
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> ${JSON.stringify(recorded)}`,
      // Compose interpolates \${UID}/\${GID}; a compose call without them fails here, the way it
      // fails for real when the broker's environment lacks them.
      'case "$*" in compose*) if [ -z "$UID" ] || [ -z "$GID" ] || [ "$UID" = ambient-uid ] || [ "$GID" = ambient-gid ]; then echo "required variable UID is missing a value" >&2; exit 1; fi; printf \'identity uid=%s gid=%s\\n\' "$UID" "$GID" >> ' +
        JSON.stringify(recorded) +
        ' ;; esac',
      'case "$*" in',
      arm('config --services', stub.services, 'echo gcb'),
      arm('config --images', stub.images, 'echo "code-vaults/gcb-host:dev"'),
      arm('config --format json', stub.config, `echo '{"services":{"gcb":{}}}'`),
      arm('up -d --no-deps', stub.up, `touch ${JSON.stringify(replaced)}; exit 0`),
      arm('build --target client', stub.clientBuild, 'exit 0'),
      arm('build --target', stub.build, 'exit 0'),
      arm(
        'ps -q',
        stub.ps,
        `if [ -e ${JSON.stringify(replaced)} ]; then echo def456; else echo abc123; fi`,
      ),
      arm('test -x /home/app/.dsh/bin/gcb', stub.staged, 'exit 1'),
      arm('gcb probe', stub.probe, 'exit 0'),
      arm('inspect --format {{.Image}}', stub.previousImage, 'echo oldimage'),
      arm('tag ', stub.tag, 'exit 0'),
      arm('inspect --type container --format', stub.dshMounts, 'echo "true []"'),
      arm('inspect', stub.inspect, 'echo "running healthy"'),
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const gitPath = path.join(host.root, 'git')
  await writeFile(
    gitPath,
    [
      '#!/bin/sh',
      `printf 'git %s\n' "$*" >> ${JSON.stringify(recorded)}`,
      // `gcb.update` reads the commit it pins the host broker to, and whether an ssh command is
      // configured before it pulls.
      'case "$*" in',
      // git exits 1 for a key that is not set — the branch the operation must read as "unset".
      '  *"status --porcelain"*) if [ -n "$FAIL_STATUS" ]; then echo "status is unreadable" >&2; exit 2; fi; printf "%s" "${STATUS:-}" ;;',
      '  *"config --get core.sshCommand"*) if [ -n "$FAIL_CONFIG" ]; then echo "config is unreadable" >&2; exit 2; fi; if [ "${CORE_SSH+x}" != x ]; then exit 1; fi; printf "%s" "$CORE_SSH" ;;',
      '  *"fetch --prune origin"*) if [ -n "$FAIL_PULL" ]; then echo "no route to the remote" >&2; exit 1; fi; printf "ssh=%s gitdir=%s wrapper=%s\\n" "${GIT_SSH_COMMAND:-none}" "${GIT_DIR-unset}" "${GIT_SSH:-none}" >> ' +
        JSON.stringify(recorded) +
        ' ;;',
      '  *"checkout --detach --quiet --no-overwrite-ignore refs/remotes/origin/main"*) ' +
        (stub.checkout ?? ':') +
        ' ;;',
      '  *"rev-parse HEAD"*) printf "%s" "${SHA:-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa}" ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const gcbCheckout = path.join(host.root, 'gcb')
  const gcbSocket = path.join(host.root, 'gcb-socket', 'broker.sock')
  const deployDir = stub.host === true ? path.join(host.root, '.broker-host') : undefined
  // `c` is not the fake git's commit (`a`), so a pin write is a visible change.
  const oldSha = 'c'.repeat(COMMIT_CHARS)
  if (deployDir !== undefined) {
    await mkdir(path.join(deployDir, 'app'), { recursive: true })
    await writeFile(path.join(deployDir, 'app.ref'), `${oldSha}\n`)
    await writeFile(path.join(deployDir, 'app', 'STAGED.json'), JSON.stringify({ sha: oldSha }))
  }
  const gcbComposeFiles = Array.from({ length: stub.files ?? 1 }, (_, index) =>
    path.join(host.root, `gcb-compose-${String(index)}.yml`),
  )
  await mkdir(gcbCheckout)
  for (const file of gcbComposeFiles) {
    await writeFile(file, 'services: {}\n')
  }
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    gcbCheckout,
    gcbSocket,
    gcbCompose: gcbComposeFiles.join(','),
    gcbProbeRepo: 'devockr/idsh',
    ...(stub.clientImage === undefined ? {} : { gcbClientImage: stub.clientImage }),
    ...(deployDir === undefined ? {} : { gcbDeployDir: deployDir, gcbHostUpdate: true }),
    ...(stub.execTimeoutMs === undefined ? {} : { execTimeoutMs: stub.execTimeoutMs }),
  })
  const connection = client(host.socketPath)
  return {
    host,
    connection,
    ...(deployDir === undefined
      ? {}
      : {
          pinFile: path.join(deployDir, 'app.ref'),
          pidFile: path.join(deployDir, 'gcb-host.pid'),
          stagedFile: path.join(deployDir, 'app', 'STAGED.json'),
        }),
    calls: () => readFile(recorded, 'utf8'),
    async close() {
      connection.close()
      await broker.close()
    },
  }
}

/** A live process whose command line names the deployment's staged CLI, for the ownership check. */
function startFakeDaemon(deployDir: string): { pid: number; stop(): void } {
  const cli = path.join(deployDir, 'app', 'packages', 'host', 'bin', 'gcb.js')
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)', cli], {
    stdio: 'ignore',
  })
  return { pid: child.pid ?? 0, stop: () => child.kill() }
}

void test('gcb.authorize is offered with confirmation and a followable log', async () => {
  const rig = await gcbRig({ host: true })
  const deployDir = path.dirname(rig.pinFile ?? '')
  const cli = path.join(deployDir, 'app', 'packages', 'host', 'bin', 'gcb.js')
  await mkdir(path.dirname(cli), { recursive: true })
  await writeFile(cli, 'process.exit(1)\n')
  try {
    const described = await rig.connection.request({
      op: 'ops.describe',
      args: { protocol: 1 },
    })
    const op = describedTable(described.result).ops.find(
      candidate => candidate.name === 'gcb.authorize',
    )
    assert.ok(op !== undefined)
    assert.equal(op.confirm, true)
    const properties = (op.input as { properties?: Record<string, unknown> }).properties
    assert.ok(properties !== undefined && 'log' in properties)
    assert.ok('public' in properties)
  } finally {
    await rig.close()
  }
})

void test('gcb.authorize public checks support and its lock, then runs the public flow', async () => {
  const rig = await gcbRig({ host: true })
  const deployDir = path.dirname(rig.pinFile ?? '')
  const cli = path.join(deployDir, 'app', 'packages', 'host', 'bin', 'gcb.js')
  const src = path.join(deployDir, 'app', 'packages', 'host', 'src')
  const config = path.join(deployDir, 'config', 'broker.config.yml')
  const calls = path.join(rig.host.root, 'authorize-calls.log')
  await mkdir(path.dirname(cli), { recursive: true })
  await mkdir(src, { recursive: true })
  await mkdir(path.dirname(config), { recursive: true })
  await writeFile(config, 'hosts: {}\n')
  await writeFile(path.join(src, 'token-lock.ts'), '')
  await writeFile(
    cli,
    `const fs = require('node:fs')
const args = process.argv.slice(2)
fs.writeFileSync(args[args.indexOf('--to') + 1], 'token\\n')
fs.appendFileSync(${JSON.stringify(calls)}, args.join(' ') + '\\n')
process.stdout.write('Open https://github.com/login/device and enter: TEST-CODE\\n')
`,
  )
  try {
    const unsupported = await rig.connection.request({
      op: 'gcb.authorize',
      args: { public: true, log: 'no-public' },
    })
    assert.equal(unsupported.ok, false)
    assert.equal(unsupported.error?.code, 'unavailable')
    assert.match(unsupported.error?.message ?? '', /^gcb\.authorize: .*does not support --public/u)

    await writeFile(path.join(src, 'public-token.ts'), '')
    const missingLock = await rig.connection.request({
      op: 'gcb.authorize',
      args: { public: true, log: 'no-lock' },
    })
    assert.equal(missingLock.ok, false)
    assert.equal(missingLock.error?.code, 'unavailable')
    assert.match(
      missingLock.error?.message ?? '',
      /^gcb\.authorize: .*public\.refresh\.lock.*missing or not a directory/u,
    )

    const realLock = path.join(deployDir, 'real-public-lock')
    await mkdir(realLock)
    await symlink(realLock, path.join(deployDir, 'public.refresh.lock'), 'dir')
    const linkedLock = await rig.connection.request({
      op: 'gcb.authorize',
      args: { public: true, log: 'linked-lock' },
    })
    assert.equal(linkedLock.ok, false)
    assert.equal(linkedLock.error?.code, 'unavailable')
    assert.match(
      linkedLock.error?.message ?? '',
      /^gcb\.authorize: .*public\.refresh\.lock.*missing or not a directory/u,
    )
    await unlink(path.join(deployDir, 'public.refresh.lock'))

    await mkdir(path.join(deployDir, 'public.refresh.lock'))
    await writeFile(path.join(deployDir, 'public.refresh'), '', { mode: 0o600 })
    const publicAnswer = await rig.connection.request({
      op: 'gcb.authorize',
      args: { public: true, log: 'public-flow' },
    })
    assert.equal(publicAnswer.ok, true, JSON.stringify(publicAnswer.error))
    assert.match(publicAnswer.result ?? '', /public-read OAuth App/u)
    assert.match(publicAnswer.result ?? '', /build-public-flow\.log/u)
    assert.match(
      await readFile(path.join(rig.host.root, 'build-public-flow.log'), 'utf8'),
      /Open https:\/\/github\.com\/login\/device and enter: TEST-CODE/u,
    )
    assert.equal(await readFile(path.join(deployDir, 'public.refresh'), 'utf8'), 'token\n')

    await mkdir(path.join(deployDir, 'user.refresh.lock'))
    await writeFile(path.join(deployDir, 'user.refresh'), '', { mode: 0o600 })
    const userAnswer = await rig.connection.request({ op: 'gcb.authorize', args: { log: 'user' } })
    assert.equal(userAnswer.ok, true, JSON.stringify(userAnswer.error))
    assert.doesNotMatch(userAnswer.result ?? '', /public-read OAuth App/u)
    const recorded = (await readFile(calls, 'utf8')).trim().split('\n')
    assert.ok(
      recorded[0]?.includes(
        `authorize --public --broker-container --config ${config} --to ${path.join(deployDir, 'public.refresh')}`,
      ),
    )
    assert.equal(
      recorded[1],
      `authorize --broker-container --config ${config} --to ${path.join(deployDir, 'user.refresh')}`,
    )
  } finally {
    await rig.close()
  }
})

void test('gcb.allow edits the file the daemon reports', async () => {
  const rig = await gcbRig({ host: true })
  const deployDir = path.dirname(rig.pinFile ?? '')
  const cli = path.join(deployDir, 'app', 'packages', 'host', 'bin', 'gcb.js')
  const recorded = path.join(rig.host.root, 'allow.log')
  const reported = path.join(rig.host.root, 'reported-broker.yml')
  await mkdir(path.dirname(cli), { recursive: true })
  await writeFile(reported, 'hosts: {}\n')
  const daemon = startFakeDaemon(deployDir)
  await writeFile(path.join(deployDir, 'gcb-host.pid'), `${String(daemon.pid)}\n`)
  await writeFile(
    cli,
    `const fs = require('node:fs')
const args = process.argv.slice(2)
if (args[0] === 'host' && args[1] === 'status') {
  process.stdout.write(JSON.stringify([{ pid: ${String(daemon.pid)}, config: ${JSON.stringify(reported)} }]))
} else {
  fs.writeFileSync(${JSON.stringify(recorded)}, args.join(' '))
}
`,
  )
  try {
    const answer = await rig.connection.request({
      op: 'gcb.allow',
      args: { action: 'add', repo: 'un-ts/sh-syntax' },
    })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const argv = await readFile(recorded, 'utf8')
    assert.ok(argv.endsWith(` --config ${reported}`), argv)
  } finally {
    daemon.stop()
    await rig.close()
  }
})

void test('gcb.allow changes one entry through the staged host CLI', async () => {
  const rig = await gcbRig({ host: true })
  const deployDir = path.dirname(rig.pinFile ?? '')
  const cli = path.join(deployDir, 'app', 'packages', 'host', 'bin', 'gcb.js')
  const recorded = path.join(rig.host.root, 'allow.log')
  await mkdir(path.dirname(cli), { recursive: true })
  await mkdir(path.join(deployDir, 'config'), { recursive: true })
  await writeFile(path.join(deployDir, 'config', 'broker.config.yml'), 'hosts: {}\n')
  const daemon = startFakeDaemon(deployDir)
  await writeFile(path.join(deployDir, 'gcb-host.pid'), `${String(daemon.pid)}\n`)
  await writeFile(
    cli,
    `const fs = require('node:fs')
const args = process.argv.slice(2)
if (args[0] === 'host' && args[1] === 'status') {
  process.stdout.write(JSON.stringify([{ pid: ${String(daemon.pid)}, config: ${JSON.stringify(path.join(deployDir, 'config', 'broker.config.yml'))} }]))
} else {
  fs.writeFileSync(${JSON.stringify(recorded)}, args.join(' '))
}
`,
  )
  try {
    const described = await rig.connection.request({ op: 'ops.describe', args: { protocol: 1 } })
    const describedOp = describedTable(described.result).ops.find(op => op.name === 'gcb.allow')
    assert.equal(describedOp?.confirm, true)
    const answer = await rig.connection.request({
      op: 'gcb.allow',
      args: { action: 'add', repo: 'un-ts/sh-syntax' },
    })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /allowed github\.com\/un-ts\/sh-syntax/u)
    const argv = await readFile(recorded, 'utf8')
    assert.match(argv, /config allow add github\.com un-ts\/sh-syntax --config /u)
    assert.match(argv, /config\/broker\.config\.yml$/u)
  } finally {
    daemon.stop()
    await rig.close()
  }
})

void test('gcb.allow is not offered without the host half', async () => {
  const host = await fakeHost()
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
  })
  const connection = client(host.socketPath)
  try {
    const described = await connection.request({ op: 'ops.describe', args: { protocol: 1 } })
    const ops = describedTable(described.result).ops
    assert.equal(
      ops.find(op => op.name === 'gcb.allow'),
      undefined,
    )
    const answer = await connection.request({
      op: 'gcb.allow',
      args: { action: 'add', repo: 'un-ts/sh-syntax' },
    })
    assert.equal(answer.ok, false)
    assert.equal(answer.error?.code, 'unknown-op')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('gcb.allow names a status that reports a null configuration', async () => {
  const rig = await gcbRig({ host: true })
  const deployDir = path.dirname(rig.pinFile ?? '')
  const cli = path.join(deployDir, 'app', 'packages', 'host', 'bin', 'gcb.js')
  await mkdir(path.dirname(cli), { recursive: true })
  const daemon = startFakeDaemon(deployDir)
  await writeFile(path.join(deployDir, 'gcb-host.pid'), `${String(daemon.pid)}\n`)
  await writeFile(
    cli,
    `process.stdout.write(JSON.stringify([{ pid: ${String(daemon.pid)}, config: null }]))\n`,
  )
  try {
    const answer = await rig.connection.request({
      op: 'gcb.allow',
      args: { action: 'add', repo: 'un-ts/sh-syntax' },
    })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /reports no configuration for pid/u)
  } finally {
    daemon.stop()
    await rig.close()
  }
})

void test('gcb.allow names a failed host status', async () => {
  const rig = await gcbRig({ host: true })
  const deployDir = path.dirname(rig.pinFile ?? '')
  const cli = path.join(deployDir, 'app', 'packages', 'host', 'bin', 'gcb.js')
  await mkdir(path.dirname(cli), { recursive: true })
  const daemon = startFakeDaemon(deployDir)
  await writeFile(path.join(deployDir, 'gcb-host.pid'), `${String(daemon.pid)}\n`)
  await writeFile(cli, 'process.stderr.write("no socket"); process.exit(1)\n')
  try {
    const answer = await rig.connection.request({
      op: 'gcb.allow',
      args: { action: 'add', repo: 'un-ts/sh-syntax' },
    })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /gcb host status failed: .*no socket/u)
  } finally {
    daemon.stop()
    await rig.close()
  }
})

void test('gcb.allow names a pid that is not this deployment', async () => {
  const rig = await gcbRig({ host: true })
  const deployDir = path.dirname(rig.pinFile ?? '')
  const cli = path.join(deployDir, 'app', 'packages', 'host', 'bin', 'gcb.js')
  await mkdir(path.dirname(cli), { recursive: true })
  await writeFile(cli, 'process.exit(0)\n')
  const foreign = spawn('sh', ['-c', 'sleep 60'], { stdio: 'ignore' })
  await writeFile(path.join(deployDir, 'gcb-host.pid'), `${String(foreign.pid)}\n`)
  try {
    const answer = await rig.connection.request({
      op: 'gcb.allow',
      args: { action: 'add', repo: 'un-ts/sh-syntax' },
    })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /does not run from this deployment/u)
  } finally {
    foreign.kill()
    await rig.close()
  }
})

void test('gcb.allow names a status that has no entry for the pid', async () => {
  const rig = await gcbRig({ host: true })
  const deployDir = path.dirname(rig.pinFile ?? '')
  const cli = path.join(deployDir, 'app', 'packages', 'host', 'bin', 'gcb.js')
  await mkdir(path.dirname(cli), { recursive: true })
  const daemon = startFakeDaemon(deployDir)
  await writeFile(path.join(deployDir, 'gcb-host.pid'), `${String(daemon.pid)}\n`)
  await writeFile(
    cli,
    `process.stdout.write(JSON.stringify([{ pid: 1, config: '/x' }, { pid: 2, config: '/y' }]))\n`,
  )
  try {
    const answer = await rig.connection.request({
      op: 'gcb.allow',
      args: { action: 'add', repo: 'un-ts/sh-syntax' },
    })
    assert.equal(answer.ok, false)
    const message = JSON.stringify(answer.error)
    assert.match(message, /has no entry for pid \d+/u)
    assert.match(message, /it reports 1, 2/u)
    assert.match(message, /gcb-host\.pid stale/u)
  } finally {
    daemon.stop()
    await rig.close()
  }
})

void test('gcb.allow names a staged CLI that is missing', async () => {
  const rig = await gcbRig({ host: true })
  try {
    const answer = await rig.connection.request({
      op: 'gcb.allow',
      args: { action: 'remove', repo: 'un-ts/sh-syntax' },
    })
    assert.equal(answer.ok, false)
    assert.match(
      JSON.stringify(answer.error),
      /is not staged; start the broker with --gcb-host and --gcb-checkout/u,
    )
  } finally {
    await rig.close()
  }
})

void test('gcb.update is offered only when its three values are configured', async () => {
  const host = await fakeHost()
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
  })
  const connection = client(host.socketPath)
  try {
    const described = await connection.request({
      op: 'ops.describe',
      args: { protocol: 1 },
    })
    const ops = describedTable(described.result).ops
    assert.equal(
      ops.find(op => op.name === 'gcb.update'),
      undefined,
    )
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('gcb.update says when there was no image to restore', async () => {
  // No running container before the update: the tag moves, but there is nothing to restore.
  const rig = await gcbRig({ up: 'exit 1', ps: 'exit 0' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    const message = JSON.stringify(answer.error)
    assert.match(message, /recreate failed/u)
    assert.match(message, /no running image was recorded, so the tag was not restored/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update probes the staged client when the container has one', async () => {
  const rig = await gcbRig({ staged: 'exit 0' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const recorded = await rig.calls()
    assert.match(recorded, /exec dsh \/home\/app\/\.dsh\/bin\/gcb probe --repo devockr\/idsh/u)
    assert.match(
      answer.result ?? '',
      /probe: devockr\/idsh allowed via \/home\/app\/\.dsh\/bin\/gcb/u,
    )
  } finally {
    await rig.close()
  }
})

void test('gcb.update reports a failed tag restore', async () => {
  const rig = await gcbRig({ up: 'exit 1', tag: 'exit 1' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    const message = JSON.stringify(answer.error)
    assert.match(message, /recreate failed/u)
    // The recovery failure and the image it should have gone back to are both named.
    assert.match(message, /restoring oldimage to code-vaults\/gcb-host:dev failed/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update restores the broker tag when the recreate fails', async () => {
  const rig = await gcbRig({ up: 'exit 1' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    const message = JSON.stringify(answer.error)
    assert.match(message, /recreate failed/u)
    // The tag the service runs is the one it had, and the answer says so.
    assert.match(await rig.calls(), /tag oldimage code-vaults\/gcb-host:dev/u)
    assert.match(message, /the tag is back on oldimage/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update pulls, builds the one image and probes the deployment', async () => {
  const rig = await gcbRig()
  try {
    const described = await rig.connection.request({
      op: 'ops.describe',
      args: { protocol: 1 },
    })
    const ops = describedTable(described.result).ops
    const update = ops.find(op => op.name === 'gcb.update')
    assert.ok(update !== undefined)
    assert.equal(update.confirm, true)
    // The operation outlasts every step it runs: the image, the optional client build and the
    // recreate at the build budget, the probe, the local queries, the bounded fetch and checkout,
    // and the host wait.
    assert.equal(
      update.timeoutMs,
      3 * BUILD_TIMEOUT_MS +
        BUILD_TIMEOUT_MS +
        GCB_STAGE_QUERIES * GCB_STAGE_QUERY_MS +
        GCB_PROBE_MS +
        GCB_QUERY_COUNT * GCB_QUERY_MS +
        GCB_PRELUDE_STEPS * GCB_QUERY_MS +
        2 * GCB_PULL_MS +
        GCB_HOST_WAIT_MS,
    )

    // The runner may export UID/GID of its own; the sentinel proves the compose calls got `composeEnv`
    // rather than whatever the process happened to inherit.
    const answer = await withAmbientUid(() =>
      rig.connection.request({ op: 'gcb.update', args: {} }),
    )
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const recorded = await rig.calls()
    assert.match(recorded, /git -C .*gcb fetch --prune origin/u)
    assert.match(
      recorded,
      /git -C .*gcb checkout --detach --quiet --no-overwrite-ignore refs\/remotes\/origin\/main/u,
    )
    assert.match(recorded, /compose -f .*gcb-compose-0\.yml config --services/u)
    assert.match(recorded, /compose -f .*gcb-compose-0\.yml config --images gcb/u)
    assert.match(recorded, /build --target host -t code-vaults\/gcb-host:dev \./u)
    assert.match(
      recorded,
      /compose -f .*gcb-compose-0\.yml up -d --no-deps --no-build --pull never --wait gcb/u,
    )
    assert.doesNotMatch(
      recorded,
      /compose -f .*gcb-compose-0\.yml up(?! -d --no-deps --no-build --pull never --wait gcb$)/mu,
    )
    assert.match(recorded, /compose -f .*gcb-compose-0\.yml ps -q gcb/u)
    // The image read happens before the recreate (so a failure can restore the tag), and the state
    // read is the new container's, not the one that was running before it.
    assert.match(recorded, /inspect --format \{\{\.Image\}\} abc123/u)
    assert.match(recorded, /inspect --format \{\{.State\.Status\}\}.* def456/u)
    assert.match(recorded, /exec dsh gcb probe --repo devockr\/idsh/u)
    // The identity is the process's, not a hard-coded value a compose call happens to carry.
    const identities = recorded.split('\n').filter(line => line.startsWith('identity '))
    assert.ok(identities.length > 0)
    const expected = `identity uid=${String(process.getuid?.())} gid=${String(process.getgid?.())}`
    for (const line of identities) {
      assert.equal(line, expected)
    }
    // The same pattern the replica test forbids does match a real build and recreate, so its
    // absence there means something.
    assert.match(recorded, /(?:^build |compose -f .*gcb-compose-0\.yml up )/mu)
    assert.match(answer.result ?? '', /image: code-vaults\/gcb-host:dev/u)
    assert.match(answer.result ?? '', /state: running healthy; probe: devockr\/idsh allowed/u)
    assert.doesNotMatch(answer.result ?? '', /state: [^;]*; state: /u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update allows a checkout slower than the exec timeout', async () => {
  const rig = await gcbRig({ checkout: 'sleep 0.3', execTimeoutMs: 100 })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(await rig.calls(), /git -C .*gcb checkout --detach /u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update refuses a compose file that names two images', async () => {
  const rig = await gcbRig({ images: 'printf "one\\ntwo\\n"' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.equal(answer.error?.code, 'unavailable')
    assert.match(answer.error?.message ?? '', /names 2 images/u)
  } finally {
    await rig.close()
  }
})

void test('a combined failure after the pin carries the convergence hint', async () => {
  // The build succeeds, the host pin moves, and the recreate fails: the answer has to say that the
  // host half is ahead, because re-running is what converges it.
  const rig = await gcbRig({ host: true, up: 'exit 1' })
  let host: StandInHost | undefined
  try {
    host = await standInForHost(
      {
        root: rig.host.root,
        pinFile: rig.pinFile ?? '',
        pidFile: rig.pidFile ?? '',
        stagedFile: rig.stagedFile ?? '',
      },
      { oldSha: 'c'.repeat(COMMIT_CHARS), newSha: 'a'.repeat(COMMIT_CHARS) },
    )
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /host: pinned a{12}/u)
    assert.match(JSON.stringify(answer.error), /re-run gcb.update to converge both/u)
  } finally {
    host?.stop()
    await rig.close()
  }
})

void test('a container-only failure does not claim the host moved', async () => {
  const rig = await gcbRig({ host: true, build: 'exit 1' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: { target: 'container' } })
    assert.equal(answer.ok, false)
    const message = JSON.stringify(answer.error)
    assert.match(message, /host: skipped \(target container\)/u)
    assert.doesNotMatch(message, /host half is already on the new commit/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update leaves the host pin alone when the build fails', async () => {
  const rig = await gcbRig({ host: true, build: 'exit 1' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /build failed/u)
    assert.equal(
      rig.pinFile === undefined ? '' : (await readFile(rig.pinFile, 'utf8')).trim(),
      'c'.repeat(COMMIT_CHARS),
    )
  } finally {
    await rig.close()
  }
})

void test('gcb.update refuses a compose that has no such service', async () => {
  const rig = await gcbRig({ services: 'printf "other\\nthird\\n"' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(answer.error?.message ?? '', /has no service "gcb"; it has other, third/u)
    assert.match(answer.error?.message ?? '', /completed: fetch: origin\/main/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update names every compose file it was given', async () => {
  // A deployment renders a base file plus an overlay: both must reach every compose call.
  const rig = await gcbRig({ files: 2 })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, true)
    const recorded = await rig.calls()
    assert.match(
      recorded,
      /compose -f .*gcb-compose-0\.yml -f .*gcb-compose-1\.yml config --services/u,
    )
    assert.match(recorded, /compose -f .*gcb-compose-0\.yml -f .*gcb-compose-1\.yml up -d/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update fails when the broker refuses the probe', async () => {
  const rig = await gcbRig({ probe: 'echo "denied: not in allowlist" >&2; exit 1' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(answer.error?.message ?? '', /gcb\.update: probe failed/u)
    assert.match(answer.error?.message ?? '', /not in allowlist/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update parses stdout, so compose warnings are not names', async () => {
  const rig = await gcbRig({
    services: 'echo "WARN[0000] the UID variable is not set" >&2; echo gcb',
    images: 'echo "WARN[0000] another warning" >&2; echo "code-vaults/gcb-host:dev"',
  })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, true)
    assert.match(answer.result ?? '', /image: code-vaults\/gcb-host:dev/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update keeps the reason a parsed query failed', async () => {
  const rig = await gcbRig({
    services: 'echo "services.gcb.image must be a string" >&2; exit 1',
  })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(answer.error?.message ?? '', /must be a string/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update does not read a ps warning as a second container', async () => {
  const rig = await gcbRig({ ps: 'echo "WARN[0000] PR82_UNSET is not set" >&2; echo abc123' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, true)
    assert.match(answer.result ?? '', /state: running healthy; probe:/u)
    assert.doesNotMatch(answer.result ?? '', /state: [^;]*; state: /u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update ignores a warning an inspect emits', async () => {
  // A warning on stderr must not become part of the state string and fail the check.
  const rig = await gcbRig({
    inspect: 'echo "WARN[0000] something to say" >&2; echo "running healthy"',
  })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, true)
    assert.match(answer.result ?? '', /state: running healthy; probe:/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update accepts a broker container without a healthcheck', async () => {
  const rig = await gcbRig({ inspect: 'echo running' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, true)
    assert.match(answer.result ?? '', /state: running; probe:/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update names the state read when inspect fails', async () => {
  const rig = await gcbRig({ inspect: 'echo "no such object: abc123" >&2; exit 1' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(answer.error?.message ?? '', /inspect the container state failed/u)
    assert.match(
      answer.error?.message ?? '',
      /completed: .*recreate: up -d --no-deps --no-build --pull never --wait gcb/u,
    )
  } finally {
    await rig.close()
  }
})

void test('gcb.update reports an exited broker with the steps that worked', async () => {
  const rig = await gcbRig({ inspect: 'echo exited' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(answer.error?.message ?? '', /the broker container is exited; state: exited/u)
    assert.match(
      answer.error?.message ?? '',
      /completed: .*recreate: up -d --no-deps --no-build --pull never --wait gcb/u,
    )
  } finally {
    await rig.close()
  }
})

void test('gcb.update reports a broker container that ps does not list', async () => {
  // Compose lists only running containers, so a broker that stopped before this query is absent.
  const rig = await gcbRig({ ps: ':' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(answer.error?.message ?? '', /not running after the recreate/u)
    assert.match(
      answer.error?.message ?? '',
      /completed: .*recreate: up -d --no-deps --no-build --pull never --wait gcb/u,
    )
  } finally {
    await rig.close()
  }
})

void test('gcb.update refuses a service that declares a scale', async () => {
  // The short form: `scale` at the service's top level, without `deploy.replicas`.
  const rig = await gcbRig({ config: `echo '{"services":{"gcb":{"scale":2}}}'` })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(answer.error?.message ?? '', /declares 2 replicas; gcb.update expects one/u)
    assert.match(answer.error?.message ?? '', /completed: fetch: origin\/main.*; image: /u)
    // Refused before either side effect, like the `deploy.replicas` form.
    const recorded = await rig.calls()
    assert.doesNotMatch(recorded, /^(?:build |compose -f .* up )/mu)
  } finally {
    await rig.close()
  }
})

void test('gcb.update refuses a service that declares replicas', async () => {
  const rig = await gcbRig({
    config: `echo '{"services":{"gcb":{"deploy":{"replicas":2}}}}'`,
  })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(answer.error?.message ?? '', /declares 2 replicas; gcb.update expects one/u)
    // Refused before the build: the completed list ends at the image the compose names.
    assert.match(answer.error?.message ?? '', /completed: fetch: origin\/main.*; image: /u)
    assert.doesNotMatch(answer.error?.message ?? '', /build: ok/u)
    // Refused before either side effect: no build, no recreate.
    const recorded = await rig.calls()
    assert.doesNotMatch(recorded, /(?:^build |compose -f .*gcb-compose-0\.yml up )/mu)
  } finally {
    await rig.close()
  }
})

void test('gcb.update refuses a broker socket directory dsh does not mount', async () => {
  const rig = await gcbRig({
    config: `echo '{"services":{"gcb":{"volumes":[{"type":"bind","source":"/run/next-socket","target":"/run/git-broker"}]}}}'`,
    dshMounts: `echo 'true [{"Type":"bind","Source":"/run/current-socket","Destination":"/run/git-broker"}]'`,
  })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.equal(answer.error?.code, 'unavailable')
    assert.match(
      answer.error?.message ?? '',
      /the broker's compose mounts \/run\/git-broker from \/run\/next-socket but dsh mounts \/run\/current-socket there; a GCB-only update would leave dsh and gcb on different socket directories — recreate dsh and gcb together with the full Compose project/u,
    )
    // Refused before the build: the completed list ends at the image the compose names.
    assert.match(answer.error?.message ?? '', /completed: fetch: origin\/main.*; image: /u)
    const recorded = await rig.calls()
    assert.doesNotMatch(recorded, /(?:^build |compose -f .*gcb-compose-0\.yml up )/mu)
  } finally {
    await rig.close()
  }
})

void test('gcb.update allows a broker socket directory dsh already mounts', async () => {
  const rig = await gcbRig({
    config: `echo '{"services":{"gcb":{"volumes":[{"type":"bind","source":"/run/socket","target":"/run/git-broker"}]}}}'`,
    dshMounts: `echo 'true [{"Type":"bind","Source":"/run/socket","Destination":"/run/git-broker"}]'`,
  })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
  } finally {
    await rig.close()
  }
})

void test('gcb.update compares the socket mount directory by real path', async () => {
  const rig = await gcbRig({ aliasSocket: true })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
  } finally {
    await rig.close()
  }
})

void test('gcb.update refuses when the dsh socket mount cannot be read', async () => {
  const rig = await gcbRig({
    dshMounts: 'echo "Error response from daemon: daemon unavailable" >&2; exit 1',
  })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.equal(answer.error?.code, 'unavailable')
    assert.match(
      answer.error?.message ?? '',
      /dsh socket mount could not be read; a GCB-only update cannot verify that dsh and gcb use the same \/run\/git-broker/u,
    )
    const recorded = await rig.calls()
    assert.doesNotMatch(recorded, /(?:^build |compose -f .*gcb-compose-0\.yml up )/mu)
  } finally {
    await rig.close()
  }
})

void test('gcb.update allows a broker socket directory when dsh does not exist', async () => {
  const rig = await gcbRig({
    dshMounts: 'echo "Error response from daemon: No such container: dsh" >&2; exit 1',
  })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
  } finally {
    await rig.close()
  }
})

void test('gcb.update stops at the step whose build failed', async () => {
  const rig = await gcbRig({ build: 'echo "no space left on device" >&2; exit 1' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(answer.error?.message ?? '', /gcb\.update: build failed/u)
    assert.match(answer.error?.message ?? '', /no space left on device/u)
    assert.match(answer.error?.message ?? '', /completed: fetch: origin\/main.*; image: /u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update stops at the step whose recreate failed', async () => {
  const rig = await gcbRig({ up: 'echo "port is already allocated" >&2; exit 1' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(answer.error?.message ?? '', /gcb\.update: recreate failed/u)
    assert.match(answer.error?.message ?? '', /port is already allocated/u)
    assert.match(answer.error?.message ?? '', /completed: .*build: ok/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update refuses a service that runs two containers', async () => {
  // `--scale` on the command line never reaches deploy.replicas, so the listed containers decide.
  const rig = await gcbRig({ ps: 'printf "abc123\\ndef456\\n"' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(answer.error?.message ?? '', /runs 2 containers; gcb.update expects one/u)
    assert.match(answer.error?.message ?? '', /completed: .*recreate: /u)
  } finally {
    await rig.close()
  }
})

void test('an empty compose list is refused at boot', async () => {
  const host = await fakeHost()
  await assert.rejects(
    startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
      gcbCompose: ' , ',
    }),
    /--gcb-compose needs at least one file/u,
  )
})

void test('--gcb-socket must stay outside the deployment checkout', async () => {
  const host = await fakeHost()
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  for (const empty of ['', '   ']) {
    await assert.rejects(
      startBroker({
        socketPath: host.socketPath,
        auditPath: host.auditPath,
        logDir: host.logDir,
        procDir: host.procDir,
        gcbSocket: empty,
      }),
      /--gcb-socket must be a non-empty path/u,
    )
  }
  await assert.rejects(
    startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
      checkout,
      gcbSocket: path.join(checkout, '.dsh', 'git-broker', 'broker.sock'),
    }),
    /must not be inside the deployment checkout/u,
  )
  const outside = path.join(host.root, 'outside-socket')
  await mkdir(outside)
  const escaped = path.join(checkout, 'gcb-socket')
  await symlink(outside, escaped)
  await assert.rejects(
    startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
      checkout,
      gcbSocket: path.join(escaped, 'broker.sock'),
    }),
    /must not be inside the deployment checkout/u,
  )
  const dshState = path.join(checkout, '.dsh')
  await mkdir(dshState)
  const alias = path.join(host.root, 'checkout-alias')
  await symlink(dshState, alias)
  await assert.rejects(
    startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
      checkout,
      gcbSocket: path.join(alias, 'broker.sock'),
    }),
    /must not be inside the deployment checkout/u,
  )
  const realCheckout = path.join(host.root, 'real-checkout')
  await mkdir(realCheckout)
  const checkoutLink = path.join(host.root, 'checkout-link')
  await symlink(realCheckout, checkoutLink)
  await assert.rejects(
    startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
      checkout: checkoutLink,
      gcbSocket: path.join(realCheckout, 'broker.sock'),
    }),
    /must not be inside the deployment checkout/u,
  )
})

void test('--gcb-socket directory must contain only the socket', async () => {
  const host = await fakeHost()
  const socketDir = path.join(host.root, 'gcb-socket')
  await mkdir(socketDir)
  await writeFile(path.join(socketDir, 'app.pem'), 'secret')
  await assert.rejects(
    startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
      gcbSocket: path.join(socketDir, 'broker.sock'),
    }),
    /--gcb-socket directory .* must contain only broker\.sock; dsh mounts the directory read-only/u,
  )
  await rm(path.join(socketDir, 'app.pem'))
  await writeFile(path.join(socketDir, 'broker.sock'), 'not a socket')
  await assert.rejects(
    startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
      gcbSocket: path.join(socketDir, 'broker.sock'),
    }),
    /--gcb-socket .* must be a socket; dsh mounts the directory read-only/u,
  )
  await rm(path.join(socketDir, 'broker.sock'))
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    gcbSocket: path.join(socketDir, 'broker.sock'),
  })
  await broker.close()
  await chmod(socketDir, GROUP_WRITABLE_DIRECTORY_MODE)
  await assert.rejects(
    startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
      gcbSocket: path.join(socketDir, 'broker.sock'),
    }),
    /--gcb-socket directory .* must not be group- or world-writable/u,
  )
  await chmod(socketDir, DIRECTORY_MODE)
  const targetDir = path.join(host.root, 'socket-target')
  await mkdir(targetDir)
  const targetSocket = path.join(targetDir, 'broker.sock')
  const targetServer = net.createServer()
  await new Promise<void>((resolve, reject) => {
    targetServer.once('error', reject)
    targetServer.listen(targetSocket, resolve)
  })
  const linkedDir = path.join(host.root, 'socket-linked')
  await mkdir(linkedDir)
  await symlink(targetSocket, path.join(linkedDir, 'broker.sock'))
  let started: RunningBroker | undefined
  try {
    await assert.rejects(async () => {
      started = await startBroker({
        socketPath: host.socketPath,
        auditPath: host.auditPath,
        logDir: host.logDir,
        procDir: host.procDir,
        gcbSocket: path.join(linkedDir, 'broker.sock'),
      })
    }, /--gcb-socket .* must be a socket; dsh mounts the directory read-only/u)
  } finally {
    await started?.close()
    await new Promise<void>(resolve => targetServer.close(() => resolve()))
  }
})

void test('--gcb-socket path components must be host-controlled', async () => {
  const host = await fakeHost()
  const parent = path.join(host.root, 'shared')
  const socketDir = path.join(parent, 'gcb-socket')
  await mkdir(parent)
  await mkdir(socketDir, { mode: DIRECTORY_MODE })
  await chmod(parent, GROUP_WRITABLE_DIRECTORY_MODE)
  try {
    await assert.rejects(
      startBroker({
        socketPath: host.socketPath,
        auditPath: host.auditPath,
        logDir: host.logDir,
        procDir: host.procDir,
        gcbSocket: path.join(socketDir, 'broker.sock'),
      }),
      /--gcb-socket path component .* must not be group- or world-writable/u,
    )
    const stickyParent = path.join(host.root, 'sticky')
    await mkdir(stickyParent)
    await chmod(stickyParent, STICKY_GROUP_WRITABLE_DIRECTORY_MODE)
    try {
      await assert.rejects(
        startBroker({
          socketPath: host.socketPath,
          auditPath: host.auditPath,
          logDir: host.logDir,
          procDir: host.procDir,
          gcbSocket: path.join(stickyParent, 'gcb-socket', 'broker.sock'),
        }),
        /--gcb-socket path component .* must not be group- or world-writable/u,
      )
    } finally {
      await chmod(stickyParent, DIRECTORY_MODE)
    }
    const existingStickyParent = path.join(host.root, 'sticky-existing')
    await mkdir(existingStickyParent)
    await mkdir(path.join(existingStickyParent, 'gcb-socket'), { mode: DIRECTORY_MODE })
    await chmod(existingStickyParent, STICKY_GROUP_WRITABLE_DIRECTORY_MODE)
    let accepted: RunningBroker | undefined
    try {
      accepted = await startBroker({
        socketPath: host.socketPath,
        auditPath: host.auditPath,
        logDir: host.logDir,
        procDir: host.procDir,
        gcbSocket: path.join(existingStickyParent, 'gcb-socket', 'broker.sock'),
      })
    } finally {
      await accepted?.close()
      await chmod(existingStickyParent, DIRECTORY_MODE)
    }
  } finally {
    await chmod(parent, DIRECTORY_MODE)
  }
})

void test('--gcb-socket validates the resolved socket directory', async () => {
  const host = await fakeHost()
  const targetDir = path.join(host.root, 'resolved-socket')
  await mkdir(targetDir)
  const targetSocket = path.join(targetDir, 'broker.sock')
  const server = net.createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(targetSocket, resolve)
  })
  try {
    await chmod(targetDir, GROUP_WRITABLE_DIRECTORY_MODE)
    const aliasDir = path.join(host.root, 'socket-alias')
    await mkdir(aliasDir)
    await symlink(targetSocket, path.join(aliasDir, 'broker.sock'))
    await assert.rejects(
      startBroker({
        socketPath: host.socketPath,
        auditPath: host.auditPath,
        logDir: host.logDir,
        procDir: host.procDir,
        gcbSocket: path.join(aliasDir, 'broker.sock'),
      }),
      /--gcb-socket directory .*resolved-socket.*must not be group- or world-writable/u,
    )
  } finally {
    await chmod(targetDir, DIRECTORY_MODE)
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

void test('--gcb-socket resolution fails closed', async () => {
  const host = await fakeHost()
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const blocked = path.join(host.root, 'blocked')
  await writeFile(blocked, '')
  const blockedAlias = path.join(host.root, 'blocked-alias')
  await symlink(blocked, blockedAlias)
  await assert.rejects(
    startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
      checkout,
      gcbSocket: path.join(blockedAlias, 'broker.sock'),
    }),
    /--gcb-socket could not be resolved: .*ENOTDIR/u,
  )
  const dangling = path.join(host.root, 'dangling')
  await symlink(path.join(host.root, 'missing'), dangling)
  await assert.rejects(
    startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
      checkout,
      gcbSocket: path.join(dangling, 'broker.sock'),
    }),
    /--gcb-socket could not be resolved: .*ENOENT/u,
  )
  const trusted = path.join(host.root, 'trusted')
  await mkdir(trusted)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    checkout,
    gcbSocket: path.join(trusted, 'broker.sock'),
  })
  await broker.close()
})

void test('a source-root build without --gcb-socket fails closed', async () => {
  const host = await fakeHost()
  const gitPath = path.join(host.root, 'git')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(dockerPath, '#!/bin/sh\nexit 99\n', { mode: 0o755 })
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"ls-remote origin refs/heads/*"*)
    printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\n'
    printf 'bbbbbbbb22222222222222222222222222222222 refs/heads/feat\\n'
    ;;
  *"ls-remote origin refs/pull/82/head"*)
    printf 'bbbbbbbb22222222222222222222222222222222 refs/pull/82/head\\n'
    ;;
  *"diff --name-only --no-renames"*) printf 'Dockerfile.dev\\0' ;;
  *"remote get-url origin"*) echo 'https://github.com/devockr/idsh.git' ;;
  *"ls-tree"*Dockerfile.dev*) printf '100644 blob\\n' ;;
  *"ls-tree"*Dockerfile*) printf '100644 blob\\n' ;;
  *" clone "*)
    for last; do :; done
    mkdir -p "$last"
    ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    gitPath,
    dockerPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const preview = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    const previewId = (preview.data as { previewId?: unknown }).previewId
    if (typeof previewId !== 'string') {
      throw new Error('the preview did not return an identity')
    }
    const built = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, root: 'source', rootIncludesBase: true, previewId },
    })
    assert.equal(built.ok, false)
    assert.equal(built.error?.code, 'unavailable')
    assert.match(built.error?.message ?? '', /requires --gcb-socket/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.main removes nothing when it cannot resolve the image it built', async () => {
  const host = await fakeHost()
  const dockerLog = path.join(host.root, 'docker.log')
  const dockerPath = path.join(host.root, 'docker')
  const gitPath = path.join(host.root, 'git')
  const built = path.join(host.root, 'built')
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"refs/heads/*"*) echo 'aaaaaaaa11111111111111111111111111111111 refs/heads/main' ;;
  *" clone "*) for last; do :; done; mkdir -p "$last" ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
echo "$*" >> '${dockerLog}'
case "$1" in
  image)
    case "$2" in
      ls) printf 'sha256:old1\\nsha256:old2\\n' ;;
      # Before the build the tag is resolvable; after the build it cannot be resolved.
      inspect) if [ -f '${built}' ]; then exit 1; else echo 'sha256:before'; fi ;;
      rm) echo "removed $3" ;;
    esac ;;
  inspect) echo '${ROLLBACK_TARGET}' ;;
  compose) echo "$*" ;;
  build) : > '${built}' ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.main', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    // The build stays successful and says the sweep did not finish.
    assert.match(
      answer.result ?? '',
      /the image sweep did not finish: the image this build produced/u,
    )
    const docker = await readFile(dockerLog, 'utf8')
    assert.doesNotMatch(docker, /image rm/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.main removes nothing when the image listing was cut', async () => {
  // More ids than one retained window: the ones behind the cut were never seen, so the sweep must
  // not report that it finished.
  const host = await fakeHost()
  const dockerLog = path.join(host.root, 'docker.log')
  const dockerPath = path.join(host.root, 'docker')
  const gitPath = path.join(host.root, 'git')
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"refs/heads/*"*) echo 'aaaaaaaa11111111111111111111111111111111 refs/heads/main' ;;
  *" clone "*) for last; do :; done; mkdir -p "$last" ;;
esac
`,
    { mode: 0o755 },
  )
  await writeFile(
    dockerPath,
    `#!/bin/sh
echo "$*" >> '${dockerLog}'
case "$1" in
  image)
    case "$2" in
      ls) awk 'BEGIN { for (i = 0; i < 30000; i += 1) printf "sha256:%060d\\n", i }' ;;
      inspect) echo "sha256:new" ;;
      rm) echo "removed $3" ;;
    esac ;;
  inspect) echo '${ROLLBACK_TARGET}' ;;
  compose) echo "$*" ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.main', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(
      answer.result ?? '',
      /the image sweep did not finish: more images carried the label/u,
    )
    const docker = await readFile(dockerLog, 'utf8')
    assert.doesNotMatch(docker, /image rm/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('deploy.source resolves the request without building', async () => {
  const host = await fakeHost()
  const dockerLog = path.join(host.root, 'docker.log')
  const dockerPath = path.join(host.root, 'docker')
  const gitPath = path.join(host.root, 'git')
  await writeFile(dockerPath, `#!/bin/sh\necho "$*" >> '${dockerLog}'\nexit 0\n`, {
    mode: 0o755,
  })
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"refs/pull/82/head"*) echo 'bbbbbbb2222222222222222222222222222222222 refs/pull/82/head' ;;
  *"refs/heads/*"*) printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\nbbbbbbb2222222222222222222222222222222222 refs/heads/feat\\n' ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  try {
    const answered = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(answered.ok, true, JSON.stringify(answered.error))
    assert.match(
      answered.result ?? '',
      /^PR #82 \(feat\); source bbbbbbb2222222222222222222222222222222222; main aaaaaaaa11111111111111111111111111111111; root files from main$/u,
    )
    // `deploy.main` builds main, and its preview answers with main alone.
    const main = await connection.request({
      op: 'deploy.source',
      args: { for: 'deploy.main' },
    })
    assert.equal(main.ok, true, JSON.stringify(main.error))
    assert.equal(main.result, 'main')
    // A preview never builds: docker was never called.
    assert.equal(await readFile(dockerLog, 'utf8').catch(() => ''), '')
    // A request that names a source is not a request for main, however it is labelled.
    const mixed = await connection.request({
      op: 'deploy.source',
      args: { for: 'deploy.main', pr: 82 },
    })
    assert.equal(mixed.ok, false)
    assert.match(mixed.error?.message ?? '', /give pr to deploy\.build instead/u)
    // A bound the build would refuse is refused at the preview, before anyone confirms it.
    const bound = await connection.request({
      op: 'deploy.source',
      args: { for: 'deploy.main', timeoutMs: 0 },
    })
    assert.equal(bound.ok, false)
    assert.match(bound.error?.message ?? '', /timeoutMs must be between/u)
    // The whole request is checked, not only the part the preview uses: a `log` the build would
    // refuse must not reach the person as a question.
    const badLog = await connection.request({
      op: 'deploy.source',
      args: { pr: 82, log: 'bad/log' },
    })
    assert.equal(badLog.ok, false)
    assert.match(badLog.error?.message ?? '', /log must be 1-64 letters/u)
    // `deploy.build` with neither is refused here, before anyone is asked about it.
    const empty = await connection.request({ op: 'deploy.source', args: {} })
    assert.equal(empty.ok, false)
    assert.match(empty.error?.message ?? '', /give exactly one of pr or sha/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('ops.describe answers the bare table to a client that declares nothing', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(dockerPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
  })
  const connection = client(host.socketPath)
  try {
    // An older plugin throws unless this is an array: the envelope is for clients that ask for it.
    const legacy = await connection.request({ op: 'ops.describe', args: {} })
    const parsed: unknown = JSON.parse(legacy.result ?? 'null')
    assert.equal(Array.isArray(parsed), true)

    const declared = await connection.request({
      op: 'ops.describe',
      args: { protocol: 1 },
    })
    const envelope: unknown = JSON.parse(declared.result ?? 'null')
    assert.equal(typeof envelope, 'object')
    assert.equal((envelope as { protocol?: unknown }).protocol, 1)
    assert.equal(Array.isArray((envelope as { ops?: unknown }).ops), true)

    // A field this broker does not know is ignored rather than refused: the request is versioned
    // too, and a newer client still gets the table and the protocol this broker speaks.
    const extra = await connection.request({
      op: 'ops.describe',
      args: { protocol: 1, something: true },
    })
    assert.equal(extra.ok, true)
    assert.equal((JSON.parse(extra.result ?? 'null') as { protocol?: unknown }).protocol, 1)

    // A wrong type is the caller's mistake, not a shape to guess at.
    const wrong = await connection.request({
      op: 'ops.describe',
      args: { protocol: 'one' },
    })
    assert.equal(wrong.ok, false)
    assert.match(wrong.error?.message ?? '', /protocol must be an integer/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

/** A broker configured for the host half of `gcb.update`: a fake git, no container. */
async function hostUpdateRig(): Promise<{
  host: FakeHost
  calls: string
  deployDir: string
  pinFile: string
  pidFile: string
  stagedFile: string
  connection: Client
  close(): Promise<void>
}> {
  const host = await fakeHost()
  const deployDir = path.join(host.root, '.broker-host')
  const appDir = path.join(deployDir, 'app')
  await mkdir(appDir, { recursive: true })
  const pinFile = path.join(deployDir, 'app.ref')
  const pidFile = path.join(deployDir, 'gcb-host.pid')
  const stagedFile = path.join(appDir, 'STAGED.json')
  const oldSha = 'a'.repeat(COMMIT_CHARS)
  await writeFile(pinFile, `${oldSha}\n`)
  await writeFile(stagedFile, JSON.stringify({ sha: oldSha }))
  const calls = path.join(host.root, 'git-calls.log')
  const gitPath = path.join(host.root, 'git')
  await writeFile(
    gitPath,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> "\${CALLS}"`,
      'case "$*" in',
      '  *"fetch --prune origin"*) : ;;',
      '  *"checkout --detach --quiet --no-overwrite-ignore refs/remotes/origin/main"*) : ;;',
      '  *"status --porcelain"*) printf "%s" "$STATUS" ;;',
      `  *"rev-parse HEAD"*) echo "${'b'.repeat(COMMIT_CHARS)}" ;;`,
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const previousCalls = process.env['CALLS']
  process.env['CALLS'] = calls
  const gcbCheckout = path.join(host.root, 'gcb')
  await mkdir(gcbCheckout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath: path.join(host.root, 'docker'),
    gitPath,
    gcbCheckout,
    gcbDeployDir: deployDir,
    gcbHostUpdate: true,
  })
  const connection = client(host.socketPath)
  return {
    host,
    calls,
    deployDir,
    pinFile,
    pidFile,
    stagedFile,
    connection,
    async close() {
      connection.close()
      await broker.close()
      // The git stub reads this; leaving it behind would point later tests at a removed directory.
      if (previousCalls === undefined) {
        delete process.env['CALLS']
      } else {
        process.env['CALLS'] = previousCalls
      }
    },
  }
}

void test('gcb.update refuses a target it does not know', async () => {
  const rig = await gcbRig()
  try {
    const answer = await rig.connection.request({
      op: 'gcb.update',
      args: { target: 'neither' },
    })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /target must be both, container or host/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update stops at the fetch when the remote cannot be reached', async () => {
  const rig = await gcbRig()
  try {
    await withEnv({ FAIL_PULL: '1' }, async () => {
      const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
      assert.equal(answer.ok, false)
      const message = JSON.stringify(answer.error)
      assert.match(message, /fetch failed/u)
      assert.match(message, /no route to the remote/u)
      assert.doesNotMatch(await rig.calls(), /build --target host/u)
    })
  } finally {
    await rig.close()
  }
})

void test('gcb.update refuses a commit that is not one', async () => {
  const rig = await gcbRig()
  try {
    await withEnv({ SHA: 'not-a-commit' }, async () => {
      const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
      assert.equal(answer.ok, false)
      assert.match(JSON.stringify(answer.error), /is not a commit id/u)
      assert.doesNotMatch(await rig.calls(), /build --target host/u)
    })
  } finally {
    await rig.close()
  }
})

void test('gcb.update can retry only the host half', async () => {
  const rig = await gcbRig({ host: true })
  let host: StandInHost | undefined
  try {
    const pinFile = rig.pinFile ?? ''
    const pidFile = rig.pidFile ?? ''
    const stagedFile = rig.stagedFile ?? ''
    assert.ok(pinFile !== '' && pidFile !== '' && stagedFile !== '')
    host = await standInForHost(
      { root: rig.host.root, pinFile, pidFile, stagedFile },
      { oldSha: 'c'.repeat(COMMIT_CHARS), newSha: 'a'.repeat(COMMIT_CHARS) },
    )
    const answer = await rig.connection.request({ op: 'gcb.update', args: { target: 'host' } })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /container: skipped \(target host\)/u)
    // A host refresh does not rebuild the container.
    assert.doesNotMatch(await rig.calls(), /build --target host/u)
    assert.equal((await readFile(pinFile, 'utf8')).trim(), 'a'.repeat(COMMIT_CHARS))
  } finally {
    host?.stop()
    await rig.close()
  }
})

void test('gcb.update names the status check when it fails', async () => {
  const rig = await gcbRig()
  try {
    await withEnv({ FAIL_STATUS: '1' }, async () => {
      const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
      assert.equal(answer.ok, false)
      assert.match(JSON.stringify(answer.error), /reading the checkout status failed/u)
      assert.match(JSON.stringify(answer.error), /status is unreadable/u)
      assert.doesNotMatch(await rig.calls(), /pull --ff-only/u)
    })
  } finally {
    await rig.close()
  }
})

void test('gcb.update refuses a dirty checkout for a container-only run too', async () => {
  const rig = await gcbRig()
  try {
    await withEnv({ STATUS: ' M src/x.ts\n' }, async () => {
      const answer = await rig.connection.request({
        op: 'gcb.update',
        args: { target: 'container' },
      })
      assert.equal(answer.ok, false)
      assert.match(JSON.stringify(answer.error), /local changes/u)
      assert.doesNotMatch(await rig.calls(), /pull --ff-only/u)
    })
  } finally {
    await rig.close()
  }
})

void test('gcb.update accepts a broker launched relatively inside the deployment', async () => {
  const rig = await gcbRig({ host: true })
  let host: StandInHost | undefined
  try {
    host = await standInForHost(
      {
        root: rig.host.root,
        pinFile: rig.pinFile ?? '',
        pidFile: rig.pidFile ?? '',
        stagedFile: rig.stagedFile ?? '',
      },
      { oldSha: 'c'.repeat(COMMIT_CHARS), newSha: 'a'.repeat(COMMIT_CHARS), relative: true },
    )
    const answer = await rig.connection.request({ op: 'gcb.update', args: { target: 'host' } })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
  } finally {
    host?.stop()
    await rig.close()
  }
})

void test('gcb.update refuses a client image that names the broker image', async () => {
  const rig = await gcbRig({ clientImage: 'code-vaults/gcb-host:dev' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /name the same image/u)
    // Refused before either build: a shared tag would replace the image the service runs.
    assert.doesNotMatch(await rig.calls(), /build --target/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update keeps library/ to Docker Hub', async () => {
  // ghcr.io/x and ghcr.io/library/x are different images; only Docker Hub has a library namespace.
  const rig = await gcbRig({
    images: 'echo ghcr.io/library/gcb-host:latest',
    clientImage: 'ghcr.io/gcb-host:latest',
  })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const calls = await rig.calls()
    assert.match(calls, /build --target client -t ghcr\.io\/gcb-host:latest/u)
    assert.match(calls, /build --target host -t ghcr\.io\/library\/gcb-host:latest/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update treats the registry prefix as part of the name', async () => {
  const rig = await gcbRig({
    images: 'echo docker.io/code-vaults/gcb-host:latest',
    clientImage: 'code-vaults/gcb-host:latest',
  })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /name the same image/u)
    assert.doesNotMatch(await rig.calls(), /build --target/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update treats an omitted client tag as latest', async () => {
  // `code-vaults/gcb-host` and `code-vaults/gcb-host:latest` are the same image.
  const rig = await gcbRig({
    images: 'echo code-vaults/gcb-host:latest',
    clientImage: 'code-vaults/gcb-host',
  })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /name the same image/u)
    assert.doesNotMatch(await rig.calls(), /build --target/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update rebuilds the client image from the same checkout', async () => {
  const rig = await gcbRig({ clientImage: 'code-vaults/gcb-client:dev' })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /client: code-vaults\/gcb-client:dev/u)
    const calls = await rig.calls()
    assert.match(calls, /build --target host -t /u)
    assert.match(calls, /build --target client -t code-vaults\/gcb-client:dev/u)
  } finally {
    await rig.close()
  }
})

void test('gcb.update leaves the host pin alone when the client build fails', async () => {
  const rig = await gcbRig({
    host: true,
    clientImage: 'code-vaults/gcb-client:dev',
    clientBuild: 'exit 1',
  })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /build the client failed/u)
    assert.doesNotMatch(await rig.calls(), /build --target host/u)
    assert.doesNotMatch(await rig.calls(), /up -d --no-deps/u)
    assert.equal(
      rig.pinFile === undefined ? '' : (await readFile(rig.pinFile, 'utf8')).trim(),
      'c'.repeat(COMMIT_CHARS),
    )
  } finally {
    await rig.close()
  }
})

void test('gcb.update can retry only the container half', async () => {
  const rig = await gcbRig({ host: true })
  try {
    const answer = await rig.connection.request({ op: 'gcb.update', args: { target: 'container' } })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /host: skipped \(target container\)/u)
    // The build ran; the host pin did not move.
    assert.match(await rig.calls(), /build --target host/u)
    assert.equal(
      rig.pinFile === undefined ? '' : (await readFile(rig.pinFile, 'utf8')).trim(),
      'c'.repeat(COMMIT_CHARS),
    )
  } finally {
    await rig.close()
  }
})

void test('gcb.update refuses a half that is not configured', async () => {
  const hostOnly = await hostUpdateRig()
  try {
    const answer = await hostOnly.connection.request({
      op: 'gcb.update',
      args: { target: 'container' },
    })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /container half is not configured/u)
  } finally {
    await hostOnly.close()
  }
  const containerOnly = await gcbRig()
  try {
    const answer = await containerOnly.connection.request({
      op: 'gcb.update',
      args: { target: 'host' },
    })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /host half is not configured/u)
  } finally {
    await containerOnly.close()
  }
})

void test('gcb.update keeps real git on the checkout despite an inherited GIT_DIR', async () => {
  // A real git, not a stub: the point is that git itself accepts the environment it is given. The
  // fixture setup must not inherit the runner's repository location either.
  const host = await fakeHost()
  const fixtureEnv: NodeJS.ProcessEnv = { ...process.env }
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) {
    delete fixtureEnv[key]
  }
  const fixture = (...args: string[]): void => {
    execFileSync('git', args, { stdio: 'ignore', env: fixtureEnv })
  }
  const work = path.join(host.root, 'work')
  const origin = path.join(host.root, 'origin.git')
  fixture('init', '--bare', origin)
  fixture('init', '-b', 'main', work)
  fixture('-C', work, 'config', 'user.email', 'test@example.invalid')
  fixture('-C', work, 'config', 'user.name', 'test')
  await writeFile(path.join(work, 'a.txt'), 'one\n')
  fixture('-C', work, 'add', 'a.txt')
  fixture('-C', work, 'commit', '-m', 'one')
  fixture('-C', work, 'remote', 'add', 'origin', origin)
  fixture('-C', work, 'push', '-u', 'origin', 'main')

  const deployDir = path.join(host.root, '.broker-host')
  await mkdir(path.join(deployDir, 'app'), { recursive: true })
  const pinFile = path.join(deployDir, 'app.ref')
  const pidFile = path.join(deployDir, 'gcb-host.pid')
  const stagedFile = path.join(deployDir, 'app', 'STAGED.json')
  const oldSha = 'c'.repeat(COMMIT_CHARS)
  await writeFile(pinFile, `${oldSha}\n`)
  await writeFile(stagedFile, JSON.stringify({ sha: oldSha }))

  const inherited = process.env['GIT_DIR']
  let broker: RunningBroker | undefined
  let connection: Client | undefined
  let oldBroker: ReturnType<typeof spawn> | undefined
  let supervisor: ReturnType<typeof spawn> | undefined
  try {
    // Inside the deploy directory: the operation refuses a pid whose command line does not name it.
    const fakeBroker = path.join(deployDir, 'gcb-host.sh')
    await writeFile(fakeBroker, 'sleep 300\n')
    oldBroker = spawn('sh', [fakeBroker], { stdio: 'ignore' })
    await writeFile(pidFile, `${String(oldBroker.pid)}\n`)
    supervisor = spawn(
      'sh',
      [
        '-c',
        'while [ "$(cat "$1")" = "$2" ]; do sleep 0.1; done; sleep 300 & echo $! > "$3"; printf \'{"sha":"%s"}\\n\' "$(cat "$1")" > "$4"',
        'sh',
        pinFile,
        oldSha,
        pidFile,
        stagedFile,
      ],
      { stdio: 'ignore', detached: true },
    )
    process.env['GIT_DIR'] = path.join(host.root, 'elsewhere', '.git')
    broker = await startBroker({
      socketPath: host.socketPath,
      auditPath: host.auditPath,
      logDir: host.logDir,
      procDir: host.procDir,
      gitPath: 'git',
      gcbCheckout: work,
      gcbDeployDir: deployDir,
      gcbHostUpdate: true,
    })
    connection = client(host.socketPath)
    const answer = await connection.request({ op: 'gcb.update', args: { target: 'host' } })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    const pinned = (await readFile(pinFile, 'utf8')).trim()
    assert.match(pinned, /^[0-9a-f]{40}$/u)
    assert.notEqual(pinned, oldSha)
    const staged = JSON.parse(await readFile(stagedFile, 'utf8')) as { sha?: string }
    assert.equal(staged.sha, pinned)
  } finally {
    // Each step on its own: a failing close must not keep the processes alive.
    try {
      if (inherited === undefined) {
        delete process.env['GIT_DIR']
      } else {
        process.env['GIT_DIR'] = inherited
      }
    } finally {
      try {
        connection?.close()
      } finally {
        try {
          await broker?.close()
        } finally {
          try {
            if (supervisor?.pid !== undefined) {
              process.kill(-supervisor.pid, 'SIGKILL')
            }
          } catch {
            supervisor?.kill()
          }
          oldBroker?.kill()
        }
      }
    }
  }
})

void test('gcb.update refuses a pid under a sibling of the deploy directory', async () => {
  const rig = await hostUpdateRig()
  // The deploy directory as a string prefix, but a different path component.
  const sibling = path.join(rig.host.root, '.broker-host-elsewhere')
  await mkdir(sibling)
  const script = path.join(sibling, 'gcb-broker.sh')
  await writeFile(script, 'sleep 300\n')
  const foreign = spawn('sh', [script], { stdio: 'ignore' })
  const foreignPid = foreign.pid
  assert.ok(foreignPid !== undefined)
  try {
    await writeFile(rig.pidFile, `${String(foreignPid)}\n`)
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /does not run from/u)
    assert.equal((await readFile(rig.pinFile, 'utf8')).trim(), 'a'.repeat(COMMIT_CHARS))
    process.kill(foreignPid, 0)
  } finally {
    foreign.kill()
    await rig.close()
  }
})

void test('gcb.update refuses a deployment path nested under another directory', async () => {
  const rig = await hostUpdateRig()
  // The whole deployment path sits inside a different tree: containing it is not being it.
  const nested = path.join(rig.host.root, 'backup', path.relative('/', rig.deployDir))
  await mkdir(nested, { recursive: true })
  const script = path.join(nested, 'gcb-broker.sh')
  await writeFile(script, 'sleep 300\n')
  const foreign = spawn('sh', [script], { stdio: 'ignore' })
  const foreignPid = foreign.pid
  assert.ok(foreignPid !== undefined)
  try {
    await writeFile(rig.pidFile, `${String(foreignPid)}\n`)
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /does not run from/u)
    assert.equal((await readFile(rig.pinFile, 'utf8')).trim(), 'a'.repeat(COMMIT_CHARS))
    process.kill(foreignPid, 0)
  } finally {
    foreign.kill()
    await rig.close()
  }
})

void test('gcb.update refuses a stale pid that runs elsewhere', async () => {
  const rig = await hostUpdateRig()
  // A live process whose command line mentions gcb but not this deployment's directory.
  const foreignScript = path.join(rig.host.root, 'gcb-foreign.sh')
  await writeFile(foreignScript, 'sleep 300\n')
  const foreign = spawn('sh', [foreignScript], { stdio: 'ignore' })
  const foreignPid = foreign.pid
  assert.ok(foreignPid !== undefined)
  try {
    await writeFile(rig.pidFile, `${String(foreignPid)}\n`)
    const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /does not run from/u)
    // Refused before the pin moved, and without signalling it.
    assert.equal((await readFile(rig.pinFile, 'utf8')).trim(), 'a'.repeat(COMMIT_CHARS))
    process.kill(foreignPid, 0)
  } finally {
    foreign.kill()
    await rig.close()
  }
})

void test('gcb.update clears an inherited git repository location', async () => {
  const rig = await gcbRig()
  try {
    await withEnv({ GIT_DIR: '/elsewhere/.git' }, async () => {
      const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
      assert.equal(answer.ok, true, JSON.stringify(answer.error))
      // Removed, not blanked: git treats an empty GIT_DIR as a path and fails on it.
      assert.match(await rig.calls(), /gitdir=unset/u)
    })
  } finally {
    await rig.close()
  }
})

/**
 * Runs `work` with `vars` set (an `undefined` value removes the key) and restores every previous
 * value afterwards — including when the work throws. Inherited variables are the test's input, so
 * each one is either pinned or removed, never left to the runner.
 */
async function withEnv<T>(
  vars: Readonly<Record<string, string | undefined>>,
  work: () => Promise<T>,
): Promise<T> {
  const saved = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(vars)) {
    saved.set(key, process.env[key])
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
  try {
    return await work()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
}

interface StandInHost {
  /** The process the pid file named before the pin moved; a replacement is anything else. */
  oldPid: number | undefined
  stop(): void
}

/**
 * A stand-in for the supervisor that restarts the host broker: it waits for `app.ref` to change,
 * publishes a live replacement pid, optionally waits for `barrier`, then records the pinned commit
 * as staged. `stop` kills the supervisor's process group, so a replacement published late dies with
 * it, and the pid file is never read back.
 */
async function standInForHost(
  where: { root: string; pinFile: string; pidFile: string; stagedFile: string },
  options: { oldSha: string; newSha?: string; barrier?: string; relative?: boolean },
): Promise<StandInHost> {
  // Inside the deploy directory: the operation refuses a pid whose command line does not name it.
  const fakeBroker = path.join(path.dirname(where.pinFile), 'gcb-host.sh')
  await writeFile(fakeBroker, 'sleep 300\n')
  const oldBroker =
    options.relative === true
      ? spawn('sh', ['-c', 'exec sh gcb-host.sh'], {
          cwd: path.dirname(where.pinFile),
          stdio: 'ignore',
        })
      : spawn('sh', [fakeBroker], { stdio: 'ignore' })
  await writeFile(where.pidFile, `${String(oldBroker.pid)}\n`)
  const supervisor = spawn(
    'sh',
    [
      '-c',
      'while [ "$(cat "$1")" = "$2" ]; do sleep 0.1; done; sleep 300 & echo $! > "$3"; if [ -n "$6" ]; then while [ ! -e "$6" ]; do sleep 0.1; done; fi; if [ -n "$5" ]; then printf \'{"sha":"%s"}\\n\' "$5" > "$4"; else printf \'{"sha":"%s"}\\n\' "$(cat "$1")" > "$4"; fi',
      'sh',
      where.pinFile,
      options.oldSha,
      where.pidFile,
      where.stagedFile,
      options.newSha ?? '',
      options.barrier ?? '',
    ],
    // Its own group: everything it starts dies with `stop`.
    { stdio: 'ignore', detached: true },
  )
  return {
    oldPid: oldBroker.pid,
    stop(): void {
      if (supervisor.pid !== undefined) {
        try {
          process.kill(-supervisor.pid, 'SIGKILL')
        } catch {
          supervisor.kill()
        }
      }
      oldBroker.kill()
    },
  }
}

void test('gcb.update makes ssh non-interactive when nothing else decides it', async () => {
  const rig = await gcbRig()
  try {
    await withEnv(
      { GIT_SSH: undefined, GIT_SSH_COMMAND: undefined, CORE_SSH: undefined },
      async () => {
        const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
        assert.equal(answer.ok, true, JSON.stringify(answer.error))
        assert.match(await rig.calls(), /ssh=ssh -o BatchMode=yes -o ConnectTimeout=10/u)
      },
    )
  } finally {
    await rig.close()
  }
})

void test('gcb.update does not read a failed config query as "unset"', async () => {
  const rig = await gcbRig()
  try {
    await withEnv({ FAIL_CONFIG: '1' }, async () => {
      const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
      assert.equal(answer.ok, false)
      assert.match(JSON.stringify(answer.error), /config is unreadable/u)
    })
  } finally {
    await rig.close()
  }
})

void test('gcb.update respects an inherited GIT_SSH wrapper', async () => {
  const rig = await gcbRig()
  try {
    await withEnv(
      { GIT_SSH: '/usr/bin/ssh-wrapper', GIT_SSH_COMMAND: undefined, CORE_SSH: undefined },
      async () => {
        const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
        assert.equal(answer.ok, true, JSON.stringify(answer.error))
        // The wrapper decides the ssh command; BatchMode must not replace it — and the pull ran
        // with that wrapper in its environment.
        const calls = await rig.calls()
        assert.match(calls, /ssh=none/u)
        assert.match(calls, /wrapper=\/usr\/bin\/ssh-wrapper$/mu)
      },
    )
  } finally {
    await rig.close()
  }
})

void test('gcb.update leaves a configured ssh command alone', async () => {
  const rig = await gcbRig()
  try {
    await withEnv(
      {
        GIT_SSH: undefined,
        GIT_SSH_COMMAND: undefined,
        CORE_SSH: 'ssh -o ProxyCommand=corp-proxy',
      },
      async () => {
        const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
        assert.equal(answer.ok, true, JSON.stringify(answer.error))
        assert.match(await rig.calls(), /ssh=none/u)
      },
    )
  } finally {
    await rig.close()
  }
})

void test('gcb.update is not offered without a gcb checkout', async () => {
  const host = await fakeHost()
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath: path.join(host.root, 'docker'),
    gcbHostUpdate: true,
  })
  const connection = client(host.socketPath)
  try {
    const described = await connection.request({ op: 'ops.describe', args: { protocol: 1 } })
    const ops = describedTable(described.result).ops
    assert.equal(
      ops.find(op => op.name === 'gcb.update'),
      undefined,
    )
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('gcb.update pins the host broker and waits for the restarted process', async () => {
  const rig = await hostUpdateRig()
  const barrier = path.join(rig.host.root, 'staged.barrier')
  const newSha = 'b'.repeat(COMMIT_CHARS)
  let host: StandInHost | undefined
  try {
    host = await standInForHost(
      {
        root: rig.host.root,
        pinFile: rig.pinFile,
        pidFile: rig.pidFile,
        stagedFile: rig.stagedFile,
      },
      { oldSha: 'a'.repeat(COMMIT_CHARS), newSha, barrier },
    )
    const oldPid = host.oldPid
    let settled = false
    const pending = rig.connection.request({ op: 'gcb.update', args: {} }).then(answer => {
      settled = true
      return answer
    })
    // The replacement has to be *running* before the pending assertion means anything: with no
    // new pid yet, the request would still be pending for the wrong reason.
    await waitFor(async () => {
      const restarted = Number((await readFile(rig.pidFile, 'utf8').catch(() => '')).trim())
      // The old pid sits in that file before the pin moves: only a different one is a replacement.
      if (!Number.isInteger(restarted) || restarted <= 0 || restarted === oldPid) {
        return false
      }
      try {
        process.kill(restarted, 0)
        return true
      } catch {
        return false
      }
    }, REPLACEMENT_WAIT_MS)
    // Longer than two poll intervals: a new pid is not the answer, the staged commit is.
    await new Promise(resolve => setTimeout(resolve, 3 * GCB_POLL_MS))
    assert.equal(settled, false)
    await writeFile(barrier, '')
    const answer = await pending
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /container: not configured/u)
    assert.match(answer.result ?? '', /host: pinned b{12}/u)
    assert.equal((await readFile(rig.pinFile, 'utf8')).trim(), newSha)
  } finally {
    host?.stop()
    await rig.close()
  }
})

void test('gcb.update names a host broker directory that is not there', async () => {
  const rig = await hostUpdateRig()
  const missing = path.join(rig.host.root, 'missing-broker-home')
  let broker: RunningBroker | undefined
  let connection: Client | undefined
  try {
    // Owner-only, like every other socket here: a group-writable parent rejects the socket mode.
    const secondRoot = path.join(rig.host.root, 'second')
    await mkdir(secondRoot, { mode: DIRECTORY_MODE })
    // Some filesystems (this Synology one) ignore the mode on mkdir; the socket's own check does not.
    await chmod(secondRoot, DIRECTORY_MODE)
    broker = await startBroker({
      socketPath: path.join(secondRoot, 'host.sock'),
      auditPath: path.join(rig.host.root, 'second.jsonl'),
      logDir: rig.host.logDir,
      procDir: rig.host.procDir,
      dockerPath: path.join(rig.host.root, 'docker'),
      gitPath: path.join(rig.host.root, 'git'),
      gcbCheckout: path.join(rig.host.root, 'gcb'),
      gcbDeployDir: missing,
      gcbHostUpdate: true,
    })
    connection = client(path.join(secondRoot, 'host.sock'))
    const answer = await connection.request({ op: 'gcb.update', args: {} })
    assert.equal(answer.ok, false)
    assert.match(JSON.stringify(answer.error), /missing-broker-home is not a directory/u)
    // The refusal is before the network step.
    assert.doesNotMatch(await readFile(rig.calls, 'utf8'), /pull --ff-only/u)
  } finally {
    connection?.close()
    await broker?.close()
    await rig.close()
  }
})

void test('gcb.update refuses a dirty checkout before it touches either broker', async () => {
  const rig = await hostUpdateRig()
  try {
    await withEnv({ STATUS: ' M packages/x.ts' }, async () => {
      const answer = await rig.connection.request({ op: 'gcb.update', args: {} })
      assert.equal(answer.ok, false)
      assert.match(JSON.stringify(answer.error), /local changes/u)
      // The refusal comes before the network step: nothing was pulled into the checkout.
      assert.doesNotMatch(await readFile(rig.calls, 'utf8'), /pull --ff-only/u)
    })
  } finally {
    await rig.close()
  }
})

void test('docker.ps and docker.inspect are read-only projections', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'docker-calls')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `printf '%s\n' "$*" >> ${JSON.stringify(calls)}`,
      'case "$1" in',
      '  ps) printf "gcb\tcode-vaults/gcb-host:dev\trunning\tUp 2 hours\n" ;;',
      '  inspect) echo "name=/gcb image=code-vaults/gcb-host:dev id=sha256:abc status=running health=healthy restarts=0 exit=0 oom=false started=2026-11-12T00:00:00Z" ;;',
      '  logs) printf "stdout line\n"; printf "stderr line\n" >&2 ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
  })
  const connection = client(host.socketPath)
  try {
    const ps = await connection.request({ op: 'docker.ps', args: { all: true } })
    assert.equal(ps.ok, true, JSON.stringify(ps.error))
    assert.match(ps.result ?? '', /^gcb\tcode-vaults\/gcb-host:dev\trunning\tUp 2 hours$/mu)
    const inspect = await connection.request({
      op: 'docker.inspect',
      args: { container: 'gcb' },
    })
    assert.equal(inspect.ok, true, JSON.stringify(inspect.error))
    assert.match(inspect.result ?? '', /^name=gcb image=code-vaults\/gcb-host:dev/u)
    const logs = await connection.request({
      op: 'docker.logs',
      args: { container: 'gcb', lines: 5 },
    })
    assert.equal(logs.ok, true, JSON.stringify(logs.error))
    // Container stderr is log content, not a warning to hide.
    assert.match(logs.result ?? '', /stdout line/u)
    assert.match(logs.result ?? '', /stderr line/u)
    assert.match(await readFile(calls, 'utf8'), /ps --all --format/u)
    assert.match(await readFile(calls, 'utf8'), /inspect --type container --format .*gcb$/mu)
    // A name is not an option: the argv cannot grow a flag through `container`.
    const bad = await connection.request({
      op: 'docker.inspect',
      args: { container: '-v' },
    })
    assert.equal(bad.error?.code, 'bad-argument')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('container.file reads one file inside the deployment container as dsh', async () => {
  const host = await fakeHost()
  const dockerPath = path.join(host.root, 'docker')
  const calls = path.join(host.root, 'docker-calls')
  const identityLog = path.join(host.root, 'identity-calls')
  const identityPreload = path.join(host.root, 'identity-preload.cjs')
  const appRoot = path.join(host.root, 'app')
  await mkdir(path.join(appRoot, '.dsh/profiles/web'), { recursive: true })
  await writeFile(path.join(appRoot, '.dsh/profiles/web/package.json'), '{"name":"web"}\n')
  await writeFile(path.join(appRoot, 'root-mode'), 'root-mode\n')
  await writeFile(path.join(appRoot, 'big'), Buffer.alloc(LARGE_FILE_BYTES, 0))
  await writeFile(path.join(appRoot, 'bad'), Buffer.from([INVALID_UTF8_BYTE]))
  await writeFile(path.join(appRoot, 'bad-big'), Buffer.alloc(OUTPUT_CAP_BYTES, INVALID_UTF8_BYTE))
  await writeFile(
    path.join(appRoot, 'bad-near-cap'),
    Buffer.concat([
      Buffer.alloc(NEAR_CAP_PREFIX_LENGTH, ASCII_A),
      Buffer.from([INVALID_UTF8_BYTE]),
      Buffer.from([ASCII_B, ASCII_B, ASCII_B]),
    ]),
  )
  await writeFile(
    path.join(appRoot, 'split-char'),
    Buffer.concat([Buffer.alloc(SPLIT_CHAR_PREFIX_LENGTH, ASCII_A), Buffer.from('é')]),
  )
  await writeFile(path.join(appRoot, 'bom'), Buffer.from(BOM_TEXT))
  const rawTargetDir = Buffer.concat([
    Buffer.from(path.join(appRoot, 'raw-target-')),
    Buffer.from([INVALID_UTF8_BYTE]),
  ])
  const replacementTargetDir = Buffer.from(path.join(appRoot, 'raw-target-\uFFFD'))
  await mkdir(rawTargetDir)
  await mkdir(replacementTargetDir)
  await writeFile(Buffer.concat([rawTargetDir, Buffer.from('/file')]), 'raw-target')
  await writeFile(Buffer.concat([replacementTargetDir, Buffer.from('/file')]), 'replacement-target')
  await symlink(
    Buffer.concat([Buffer.from('raw-target-'), Buffer.from([INVALID_UTF8_BYTE])]),
    path.join(appRoot, 'raw-link'),
  )
  await symlink('/proc/self/environ', path.join(appRoot, 'link'))
  await symlink('/sys/kernel/notes', path.join(appRoot, 'sys-link'))
  execFileSync('mkfifo', [path.join(appRoot, 'wait.fifo')])
  await writeFile(
    identityPreload,
    [
      "const fs = require('node:fs')",
      "const log = (line) => fs.appendFileSync(process.env.IDENTITY_LOG, line + '\\n')",
      "process.setgroups = (next) => log('groups=' + next.join(','))",
      "process.setgid = (next) => log('gid=' + next)",
      "process.setuid = (next) => log('uid=' + next)",
      '',
    ].join('\n'),
  )
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `printf '%s\n' "$*" >> ${JSON.stringify(calls)}`,
      'script=""',
      'previous=""',
      'last=""',
      'for arg in "$@"; do',
      '  if [ "$previous" = "-e" ]; then script=$arg; fi',
      '  previous=$arg',
      '  last=$arg',
      'done',
      'if [ "$last" = "/home/app/timeout" ]; then exit 124; fi',
      'mapped=$last',
      'case "$last" in',
      `  /home/app|/home/app/*) mapped="${JSON.stringify(appRoot)}\${last#/home/app}" ;;`,
      'esac',
      'puid=1026',
      'pgid=100',
      'case "$last" in',
      '  /home/app/root-mode) puid=0; pgid=0 ;;',
      'esac',
      `exec env NODE_OPTIONS="--require=${identityPreload}" IDENTITY_LOG=${JSON.stringify(identityLog)} PUID="$puid" PGID="$pgid" node -e "$script" -- "$mapped"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
  })
  const connection = client(host.socketPath)
  try {
    const file = await connection.request({
      op: 'container.file',
      args: { path: '/home/app/.dsh/profiles/web/package.json' },
    })
    assert.equal(file.ok, true, JSON.stringify(file.error))
    assert.equal(file.result, '{"name":"web"}\n')
    const recorded = await readFile(calls, 'utf8')
    assert.match(
      recorded,
      /^exec --env NODE_OPTIONS= --user 0:0 dsh timeout --kill-after=1s 9\.5s node -e /mu,
    )
    assert.match(recorded, / -- \/home\/app\/\.dsh\/profiles\/web\/package\.json$/mu)
    assert.deepEqual((await readFile(identityLog, 'utf8')).trim().split('\n'), [
      'groups=',
      'gid=100',
      'uid=1026',
    ])

    const rootMode = await connection.request({
      op: 'container.file',
      args: { path: '/home/app/root-mode' },
    })
    assert.equal(rootMode.ok, true, JSON.stringify(rootMode.error))
    assert.equal(rootMode.result, 'root-mode\n')
    assert.deepEqual((await readFile(identityLog, 'utf8')).trim().split('\n'), [
      'groups=',
      'gid=100',
      'uid=1026',
      'groups=',
      'gid=0',
      'uid=0',
    ])

    const big = await connection.request({
      op: 'container.file',
      args: { path: '/home/app/big' },
    })
    assert.equal(big.ok, true, JSON.stringify(big.error))
    assert.equal((big as { truncated?: unknown }).truncated, true)
    assert.equal(Buffer.byteLength(big.result ?? ''), MAX_OUTPUT_BYTES)

    for (const targetPath of [
      '/proc/self/environ',
      '/home/app/link',
      '/sys/kernel/notes',
      '/home/app/sys-link',
    ]) {
      const kernelState = await connection.request({
        op: 'container.file',
        args: { path: targetPath },
      })
      assert.equal(kernelState.error?.code, 'bad-argument')
      assert.match(kernelState.error?.message ?? '', /process- or kernel-state/u)
    }

    const fifo = await connection.request({
      op: 'container.file',
      args: { path: '/home/app/wait.fifo' },
    })
    assert.equal(fifo.error?.code, 'bad-argument')
    assert.match(fifo.error?.message ?? '', /regular file/u)

    const timedOut = await connection.request({
      op: 'container.file',
      args: { path: '/home/app/timeout' },
    })
    assert.equal(timedOut.error?.code, 'timeout')
    assert.match(timedOut.error?.message ?? '', /no answer within/u)

    const invalid = await connection.request({
      op: 'container.file',
      args: { path: '/home/app/bad' },
    })
    assert.equal(invalid.error?.code, 'unavailable')
    assert.match(invalid.error?.message ?? '', /not valid UTF-8/u)

    const invalidBig = await connection.request({
      op: 'container.file',
      args: { path: '/home/app/bad-big' },
    })
    assert.equal(invalidBig.error?.code, 'unavailable')
    assert.match(invalidBig.error?.message ?? '', /not valid UTF-8/u)

    const invalidNearCap = await connection.request({
      op: 'container.file',
      args: { path: '/home/app/bad-near-cap' },
    })
    assert.equal(invalidNearCap.ok, true, JSON.stringify(invalidNearCap.error))
    assert.equal((invalidNearCap as { truncated?: unknown }).truncated, true)
    assert.equal(invalidNearCap.result, 'a'.repeat(NEAR_CAP_PREFIX_LENGTH))

    const splitChar = await connection.request({
      op: 'container.file',
      args: { path: '/home/app/split-char' },
    })
    assert.equal(splitChar.ok, true, JSON.stringify(splitChar.error))
    assert.equal((splitChar as { truncated?: unknown }).truncated, true)
    assert.equal(splitChar.result, 'a'.repeat(SPLIT_CHAR_PREFIX_LENGTH))

    const bom = await connection.request({
      op: 'container.file',
      args: { path: '/home/app/bom' },
    })
    assert.equal(bom.ok, true, JSON.stringify(bom.error))
    assert.equal(bom.result, BOM_TEXT)
    assert.equal((bom as { truncated?: unknown }).truncated, undefined)

    const rawBytes = await connection.request({
      op: 'container.file',
      args: { path: '/home/app/raw-link/file' },
    })
    assert.equal(rawBytes.ok, true, JSON.stringify(rawBytes.error))
    assert.equal(rawBytes.result, 'raw-target')

    const extra = await connection.request({
      op: 'container.file',
      args: { path: '/etc/hostname', container: 'gcb' },
    })
    assert.equal(extra.error?.code, 'bad-argument')
    const callsBeforeSurrogate = (await readFile(calls, 'utf8')).trimEnd().split('\n').length
    const surrogate = await connection.request({
      op: 'container.file',
      args: { path: '/home/app/\uD800' },
    })
    assert.equal(surrogate.error?.code, 'bad-argument')
    assert.match(surrogate.error?.message ?? '', /encodable as UTF-8/u)
    assert.equal((await readFile(calls, 'utf8')).trimEnd().split('\n').length, callsBeforeSurrogate)
    for (const args of [{}, { path: 'etc/passwd' }, { path: '/etc/passwd\0' }]) {
      const bad = await connection.request({ op: 'container.file', args })
      assert.equal(bad.error?.code, 'bad-argument')
    }
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('service.status projects one systemd unit', async () => {
  const host = await fakeHost()
  const systemctlPath = path.join(host.root, 'systemctl')
  const calls = path.join(host.root, 'systemctl-calls')
  await writeFile(
    systemctlPath,
    [
      '#!/bin/sh',
      `printf '%s\n' "$*" >> ${JSON.stringify(calls)}`,
      'printf "MainPID=10757\nExecMainStatus=0\nId=sshd.service\nLoadState=loaded\nActiveState=active\nSubState=running\nUnitFileState=enabled\n"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    systemctlPath,
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({
      op: 'service.status',
      args: { name: 'sshd' },
    })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /^ActiveState=active$/mu)
    assert.match(answer.result ?? '', /^UnitFileState=enabled$/mu)
    assert.match(await readFile(calls, 'utf8'), /show --no-pager --property=.* sshd$/mu)
    // A well-formed literal escape reaches systemctl unchanged.
    const escaped = await connection.request({
      op: 'service.status',
      args: { name: 'foo\\x2dbar' },
    })
    assert.equal(escaped.ok, true, JSON.stringify(escaped.error))
    assert.match(await readFile(calls, 'utf8'), /foo\\x2dbar$/mu)
    const bad = await connection.request({
      op: 'service.status',
      args: { name: '-v' },
    })
    assert.equal(bad.error?.code, 'bad-argument')
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('an expired legacy preview releases its source inventory but stays expired', async t => {
  const host = await fakeHost()
  const gitPath = path.join(host.root, 'git')
  const diffFile = path.join(host.root, 'diff')
  const many = `${Array.from(
    { length: 3000 },
    // oxlint-disable-next-line no-magic-numbers -- a long path makes the preview exceed its budget
    (_, index) => `tools/dev/${String(index)}-${'x'.repeat(120)}`,
  ).join('\0')}\0`
  await writeFile(diffFile, many)
  await writeFile(
    gitPath,
    `#!/bin/sh
case "$*" in
  *"ls-remote origin refs/heads/*"*)
    printf 'aaaaaaaa11111111111111111111111111111111 refs/heads/main\\n'
    printf 'bbbbbbbb22222222222222222222222222222222 refs/heads/feat\\n'
    ;;
  *"ls-remote origin refs/pull/82/head"*)
    printf 'bbbbbbbb22222222222222222222222222222222 refs/pull/82/head\\n'
    ;;
  *"diff --name-only --no-renames"*) cat '${diffFile}' ;;
esac
`,
    { mode: 0o755 },
  )
  const checkout = path.join(host.root, 'checkout')
  await mkdir(checkout)
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    gitPath,
    checkout,
  })
  const connection = client(host.socketPath)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  try {
    const preview = await connection.request({ op: 'deploy.source', args: { pr: 82 } })
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    const previewId = (preview.data as { previewId?: unknown }).previewId
    assert.equal(typeof previewId, 'string')
    if (typeof previewId !== 'string' || previewId === '') {
      throw new Error('the preview did not return an identity')
    }
    assert.equal(
      legacySourcePinStateForTest().find(
        (pin: { previewId: string; hasSource: boolean }) => pin.previewId === previewId,
      )?.hasSource,
      true,
    )
    assert.equal(previewPinHasSourceForTest(previewId), true)
    now += PREVIEW_TTL_MS + 1
    const expired = await connection.request({ op: 'deploy.build', args: { pr: 82 } })
    assert.equal(expired.ok, false)
    assert.match(JSON.stringify(expired.error), /preview expired/u)
    assert.equal(
      legacySourcePinStateForTest().find(
        (pin: { previewId: string; hasSource: boolean }) => pin.previewId === previewId,
      )?.hasSource,
      false,
    )
    assert.equal(previewPinHasSourceForTest(previewId), false)
    const explicit = await connection.request({
      op: 'deploy.build',
      args: { pr: 82, previewId },
    })
    assert.equal(explicit.ok, false)
    assert.match(JSON.stringify(explicit.error), /preview expired/u)
  } finally {
    t.mock.restoreAll()
    connection.close()
    await broker.close()
  }
})

void test('host config edits preserve comments and reject unknown keys', async () => {
  const text = [
    '# host config',
    'socket: /tmp/host.sock',
    'gcb:',
    '  # socket comment',
    '  socket: /old/broker.sock    # keep this spacing',
    '  compose:',
    '    - /tmp/a.yml',
    '    - /tmp/b.yml',
    '',
  ].join('\n')
  const edited = editHostConfigGcbSocket(text, 'host.yml', '/new/broker.sock')
  assert.match(edited, /# host config/u)
  assert.match(edited, /# socket comment/u)
  assert.match(edited, /socket: \/new\/broker\.sock[ \t]+# keep this spacing/u)
  const config = parseHostConfig(edited, 'host.yml')
  assert.equal(config.gcb?.socket, '/new/broker.sock')
  assert.deepEqual(config.gcb?.compose, ['/tmp/a.yml', '/tmp/b.yml'])
  assert.throws(() => parseHostConfig('unknown: true\n'), /unknown key "unknown"/u)
  assert.throws(
    () => parseHostConfig('deployment:\n  envFile: /tmp/deploy.env\n'),
    /unknown key "deployment"/u,
  )
  assert.throws(() => parseHostConfig('gcb:\n  socket: relative\n'), /must be an absolute path/u)

  const crlf = 'gcb:\r\n  socket: /old/broker.sock\r\n# note\r\n'
  const crlfEdited = editHostConfigGcbSocket(crlf, 'host.yml', '/new/broker.sock')
  assert.ok(crlfEdited.endsWith('\r\n'))
  assert.match(crlfEdited, /# note\r\n/u)

  assert.throws(
    () => parseHostConfig('gcb:\n  compose:\n    - /tmp/a.yml,/tmp/b.yml\n'),
    /must not contain a comma/u,
  )

  const host = await fakeHost()
  const file = path.join(host.root, 'host.yml')
  await writeFile(file, text, { mode: FILE_MODE })
  await writeHostFileAtomic(file, edited)
  assert.equal(await readFile(file, 'utf8'), edited)
  assert.equal((await stat(file)).mode & MODE_MASK, FILE_MODE)
})

void test('host.layout previews and applies a comment-preserving socket layout change', async () => {
  const host = await fakeHost()
  const checkout = path.join(host.root, 'checkout')
  const state = path.join(host.root, 'state')
  const target = path.join(host.root, 'gcb-socket')
  await mkdir(checkout)
  await mkdir(state, { mode: 0o700 })
  const configPath = path.join(state, 'host.yaml')
  const oldSocket = path.join(host.root, 'old', 'broker.sock')
  const configText = [
    '# host config',
    'socket: /tmp/host.sock',
    'gcb:',
    '  # socket comment',
    `  socket: ${JSON.stringify(oldSocket)}    # keep this spacing`,
    '',
  ].join('\n')
  await writeFile(configPath, configText)
  const dockerPath = path.join(host.root, 'docker')
  const recorded = path.join(host.root, 'calls.log')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> ${JSON.stringify(recorded)}`,
      'case "$*" in',
      '  *"inspect --type container --format"*) echo \'[{"Type":"bind","Source":"/safe","Destination":"/home/app/Workspaces/idsh","RW":true}]\' ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
    configPath,
  })
  const connection = client(host.socketPath)
  try {
    const described = await connection.request({ op: 'ops.describe', args: { protocol: 1 } })
    const names = new Set(describedTable(described.result).ops.map(op => op.name))
    assert.ok(names.has('host.layout'))
    assert.ok(names.has('host.layout.apply'))

    const relative = await connection.request({
      op: 'host.layout',
      args: { gcbSocketDirectory: 'relative' },
    })
    assert.equal(relative.ok, false)
    assert.equal(relative.error?.code, 'bad-argument')
    const insideCheckout = await connection.request({
      op: 'host.layout',
      args: { gcbSocketDirectory: path.join(checkout, 'gcb-socket') },
    })
    assert.equal(insideCheckout.ok, false)
    assert.match(JSON.stringify(insideCheckout.error), /inside the deployment checkout/u)
    const overlap = await connection.request({
      op: 'host.layout',
      args: { gcbSocketDirectory: '/safe/gcb-socket' },
    })
    assert.equal(overlap.ok, false)
    assert.match(JSON.stringify(overlap.error), /overlap/u)

    const preview = await connection.request({
      op: 'host.layout',
      args: { gcbSocketDirectory: target },
    })
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    const previewId = (preview.data as { previewId?: unknown }).previewId
    assert.equal(typeof previewId, 'string')
    assert.equal(
      (preview.data as { resolvedSocketPath?: unknown }).resolvedSocketPath,
      path.join(await realpath(host.root), 'gcb-socket', 'broker.sock'),
    )
    await assert.rejects(stat(target))
    assert.equal(await readFile(configPath, 'utf8'), configText)

    const missingPreview = await connection.request({
      op: 'host.layout.apply',
      args: { gcbSocketDirectory: target },
    })
    assert.equal(missingPreview.ok, false)
    assert.match(JSON.stringify(missingPreview.error), /preview is no longer available/u)
    const freshPreview = await connection.request({
      op: 'host.layout',
      args: { gcbSocketDirectory: target },
    })
    assert.equal(freshPreview.ok, true, JSON.stringify(freshPreview.error))
    const freshPreviewId = (freshPreview.data as { previewId?: unknown }).previewId
    assert.equal(typeof freshPreviewId, 'string')
    const applied = await connection.request({
      op: 'host.layout.apply',
      args: { gcbSocketDirectory: target, previewId: freshPreviewId },
    })
    assert.equal(applied.ok, true, JSON.stringify(applied.error))
    const targetStats = await stat(target)
    assert.equal(targetStats.isDirectory(), true)
    assert.equal(targetStats.mode & MODE_MASK, DIRECTORY_MODE)
    const configAfter = await readFile(configPath, 'utf8')
    assert.match(configAfter, /# host config/u)
    assert.match(configAfter, /# socket comment/u)
    assert.equal(
      parseHostConfig(configAfter, configPath).gcb?.socket,
      path.join(target, 'broker.sock'),
    )
    assert.match(configAfter, /# keep this spacing/u)

    const stalePreview = await connection.request({
      op: 'host.layout',
      args: { gcbSocketDirectory: path.join(host.root, 'other-socket') },
    })
    assert.equal(stalePreview.ok, true, JSON.stringify(stalePreview.error))
    const stalePreviewId = (stalePreview.data as { previewId?: unknown }).previewId
    await writeFile(configPath, `${configAfter}# changed after preview\n`)
    const staleApply = await connection.request({
      op: 'host.layout.apply',
      args: {
        gcbSocketDirectory: path.join(host.root, 'other-socket'),
        previewId: stalePreviewId,
      },
    })
    assert.equal(staleApply.ok, false)
    assert.match(JSON.stringify(staleApply.error), /changed since the preview/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('host.layout keeps the configured socket filename', async () => {
  const host = await fakeHost()
  const checkout = path.join(host.root, 'checkout')
  const state = path.join(host.root, 'state')
  const target = path.join(host.root, 'gcb-socket')
  await mkdir(checkout)
  await mkdir(state, { mode: 0o700 })
  const configPath = path.join(state, 'host.yaml')
  await writeFile(
    configPath,
    `gcb:\n  socket: ${JSON.stringify(path.join(host.root, 'old', 'approval.sock'))}\n`,
  )
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      'case "$*" in',
      '  *"inspect --type container --format"*) echo \'[{"Type":"bind","Source":"/safe","Destination":"/home/app/Workspaces/idsh","RW":true}]\' ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
    configPath,
  })
  const connection = client(host.socketPath)
  try {
    const preview = await connection.request({
      op: 'host.layout',
      args: { gcbSocketDirectory: target },
    })
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    assert.equal(
      (preview.data as { resolvedSocketPath?: unknown }).resolvedSocketPath,
      path.join(await realpath(host.root), 'gcb-socket', 'approval.sock'),
    )
    const previewId = (preview.data as { previewId?: unknown }).previewId
    assert.equal(typeof previewId, 'string')
    const applied = await connection.request({
      op: 'host.layout.apply',
      args: { gcbSocketDirectory: target, previewId },
    })
    assert.equal(applied.ok, true, JSON.stringify(applied.error))
    const configAfter = await readFile(configPath, 'utf8')
    assert.equal(
      parseHostConfig(configAfter, configPath).gcb?.socket,
      path.join(target, 'approval.sock'),
    )
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('host.layout keeps the effective --gcb-socket filename when YAML omits it', async () => {
  const host = await fakeHost()
  const checkout = path.join(host.root, 'checkout')
  const state = path.join(host.root, 'state')
  const target = path.join(host.root, 'gcb-socket')
  const oldSocket = path.join(host.root, 'old', 'approval.sock')
  await mkdir(checkout)
  await mkdir(state, { mode: 0o700 })
  const configPath = path.join(state, 'host.yaml')
  await writeFile(configPath, 'gcb:\n  compose:\n    - /tmp/a.yml\n')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      'case "$*" in',
      '  *"inspect --type container --format"*) echo \'[{"Type":"bind","Source":"/safe","Destination":"/home/app/Workspaces/idsh","RW":true}]\' ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    dockerPath,
    checkout,
    configPath,
    gcbSocket: oldSocket,
  })
  const connection = client(host.socketPath)
  try {
    const preview = await connection.request({
      op: 'host.layout',
      args: { gcbSocketDirectory: target },
    })
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    assert.equal(
      (preview.data as { resolvedSocketPath?: unknown }).resolvedSocketPath,
      path.join(await realpath(host.root), 'gcb-socket', 'approval.sock'),
    )
    const previewId = (preview.data as { previewId?: unknown }).previewId
    assert.equal(typeof previewId, 'string')
    const applied = await connection.request({
      op: 'host.layout.apply',
      args: { gcbSocketDirectory: target, previewId },
    })
    assert.equal(applied.ok, true, JSON.stringify(applied.error))
    assert.equal(
      parseHostConfig(await readFile(configPath, 'utf8'), configPath).gcb?.socket,
      path.join(target, 'approval.sock'),
    )
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('host.layout validates the resolved socket path and mount targets', async () => {
  const host = await fakeHost()
  const state = path.join(host.root, 'state')
  const shared = path.join(host.root, 'shared')
  const socketTarget = path.join(shared, 'socket')
  const socketLink = path.join(host.root, 'socket-link')
  const mounted = path.join(host.root, 'mounted')
  const mountLink = path.join(host.root, 'mount-link')
  await mkdir(state, { mode: 0o700 })
  await mkdir(shared, { mode: 0o700 })
  await mkdir(socketTarget, { mode: 0o700 })
  await chmod(shared, WORLD_WRITABLE_DIRECTORY_MODE)
  await symlink(socketTarget, socketLink)
  await mkdir(mounted)
  await symlink(mounted, mountLink)
  const configPath = path.join(state, 'host.yaml')
  await writeFile(configPath, 'gcb:\n  socket: /old/broker.sock\n')
  const dockerPath = path.join(host.root, 'docker')
  const mounts = JSON.stringify([
    { Type: 'bind', Source: mountLink, Destination: '/home/app/Workspaces/idsh', RW: true },
  ])
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      'case "$*" in',
      `  *"inspect --type container --format {{json .Mounts}}"*) echo '${mounts}' ;;`,
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    container: 'dsh',
    dockerPath,
    configPath,
  })
  const connection = client(host.socketPath)
  try {
    const resolvedParent = await connection.request({
      op: 'host.layout',
      args: { gcbSocketDirectory: socketLink },
    })
    assert.equal(resolvedParent.ok, false)
    assert.match(JSON.stringify(resolvedParent.error), /must not be group- or world-writable/u)

    const resolvedMount = await connection.request({
      op: 'host.layout',
      args: { gcbSocketDirectory: path.join(mountLink, 'gcb-socket') },
    })
    assert.equal(resolvedMount.ok, false)
    assert.match(JSON.stringify(resolvedMount.error), /overlap/u)

    const mountTarget = await connection.request({
      op: 'host.layout',
      args: { gcbSocketDirectory: path.join(mounted, 'gcb-socket') },
    })
    assert.equal(mountTarget.ok, false)
    assert.match(JSON.stringify(mountTarget.error), /overlap/u)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('host.layout binds the preview to the resolved socket directory', async () => {
  const host = await fakeHost()
  const state = path.join(host.root, 'state')
  const first = path.join(host.root, 'first')
  const second = path.join(host.root, 'second')
  const socketLink = path.join(host.root, 'socket-link')
  await mkdir(state, { mode: 0o700 })
  await mkdir(first, { mode: 0o700 })
  await mkdir(second, { mode: 0o700 })
  await symlink(first, socketLink)
  const configPath = path.join(state, 'host.yaml')
  const configText = 'gcb:\n  socket: /old/broker.sock    # keep\n'
  await writeFile(configPath, configText)
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      'case "$*" in',
      '  *"inspect --type container --format {{json .Mounts}}"*) echo \'[]\' ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    container: 'dsh',
    dockerPath,
    configPath,
  })
  const connection = client(host.socketPath)
  try {
    const preview = await connection.request({
      op: 'host.layout',
      args: { gcbSocketDirectory: socketLink },
    })
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    const previewId = (preview.data as { previewId?: unknown }).previewId
    assert.equal(
      (preview.data as { resolvedSocketPath?: unknown }).resolvedSocketPath,
      path.join(await realpath(first), 'broker.sock'),
    )
    assert.ok(
      String(preview.result).includes(
        `resolved socket path: ${path.join(await realpath(first), 'broker.sock')}`,
      ),
    )
    await unlink(socketLink)
    await symlink(second, socketLink)
    const applied = await connection.request({
      op: 'host.layout.apply',
      args: { gcbSocketDirectory: socketLink, previewId },
    })
    assert.equal(applied.ok, false)
    assert.match(JSON.stringify(applied.error), /does not match this host layout request/u)
    assert.equal(await readFile(configPath, 'utf8'), configText)
  } finally {
    connection.close()
    await broker.close()
  }
})

void test('host.layout follows a symlinked config file and refuses checkout-resolved config', async () => {
  const host = await fakeHost()
  const state = path.join(host.root, 'state')
  await mkdir(state, { mode: 0o700 })
  const configPath = path.join(state, 'host.yaml')
  const configLink = path.join(state, 'host-link.yaml')
  const configText = 'gcb:\n  socket: /old/broker.sock\n'
  await writeFile(configPath, configText)
  await symlink(configPath, configLink)
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      'case "$*" in',
      '  *"inspect --type container --format {{json .Mounts}}"*) echo \'[{"Type":"bind","Source":"/safe","Destination":"/x","RW":true}]\' ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    container: 'dsh',
    dockerPath,
    configPath: configLink,
  })
  const connection = client(host.socketPath)
  try {
    const target = path.join(state, 'gcb-socket')
    const preview = await connection.request({
      op: 'host.layout',
      args: { gcbSocketDirectory: target },
    })
    assert.equal(preview.ok, true, JSON.stringify(preview.error))
    const previewId = (preview.data as { previewId?: unknown }).previewId
    const applied = await connection.request({
      op: 'host.layout.apply',
      args: { gcbSocketDirectory: target, previewId },
    })
    assert.equal(applied.ok, true, JSON.stringify(applied.error))
    assert.equal((await lstat(configLink)).isSymbolicLink(), true)
    assert.equal(
      parseHostConfig(await readFile(configPath, 'utf8'), configPath).gcb?.socket,
      path.join(target, 'broker.sock'),
    )
  } finally {
    connection.close()
    await broker.close()
  }

  const second = await fakeHost()
  const checkout = path.join(second.root, 'checkout')
  const checkoutConfig = path.join(checkout, 'host.yaml')
  const outsideConfig = path.join(second.root, 'host-link.yaml')
  await mkdir(checkout)
  await writeFile(checkoutConfig, configText)
  await symlink(checkoutConfig, outsideConfig)
  await assert.rejects(
    startBroker({
      socketPath: second.socketPath,
      auditPath: second.auditPath,
      logDir: second.logDir,
      procDir: second.procDir,
      checkout,
      configPath: outsideConfig,
    }),
    /--config must not be inside the deployment checkout/u,
  )
})

void test('compose uses the configured gcb socket and deployment directories and overrides inherited values', async () => {
  const host = await fakeHost()
  const composePath = path.join(host.root, 'compose.yml')
  const socketDirectory = path.join(host.root, 'gcb-socket')
  const deployDirectory = path.join(host.root, 'gcb-deploy')
  const checkoutPath = path.join(host.root, 'gcb-checkout')
  const envRecord = path.join(host.root, 'env.log')
  await mkdir(checkoutPath)
  await mkdir(socketDirectory, { mode: 0o700 })
  await mkdir(deployDirectory, { mode: 0o700 })
  await writeFile(composePath, 'services: {}\n')
  const dockerPath = path.join(host.root, 'docker')
  await writeFile(
    dockerPath,
    [
      '#!/bin/sh',
      `printf '%s\\n' "$*" >> ${JSON.stringify(path.join(host.root, 'calls.log'))}`,
      'case "$*" in',
      '  *"inspect --type container --format {{.Id}}"*) echo abc ;;',
      '  *"inspect --type container --format status="*) echo "status=running image=devockr/idsh:dev image-id=sha256:x created=t" ;;',
      '  *"exec abc dsh --version"*) echo "dsh 0.3.0" ;;',
      '  *"exec abc gcb --version"*) echo "gcb 0.12.3" ;;',
      '  *"ps -q gcb"*)',
      `    printf 'GCB_SOCKET_DIR=%s GCB_DEPLOY_DIR=%s OTHER=%s THIRD=%s\\n' "\${GCB_SOCKET_DIR-unset}" "\${GCB_DEPLOY_DIR-unset}" "\${OTHER-unset}" "\${THIRD-unset}" >> ${JSON.stringify(envRecord)}`,
      '    echo gcbcontainer',
      '    ;;',
      '  *"exec gcbcontainer gcb --version"*) echo "gcb 0.12.3" ;;',
      'esac',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const previousSocket = process.env['GCB_SOCKET_DIR']
  const previousDeploy = process.env['GCB_DEPLOY_DIR']
  const previousOther = process.env['OTHER']
  const previousThird = process.env['THIRD']
  process.env['GCB_SOCKET_DIR'] = 'ambient'
  process.env['GCB_DEPLOY_DIR'] = 'ambient-deploy'
  process.env['OTHER'] = 'ambient-other'
  process.env['THIRD'] = 'ambient-third'
  const broker = await startBroker({
    socketPath: host.socketPath,
    auditPath: host.auditPath,
    logDir: host.logDir,
    procDir: host.procDir,
    container: 'web',
    dockerPath,
    gcbSocket: path.join(socketDirectory, 'broker.sock'),
    gcbDeployDir: deployDirectory,
    gcbCheckout: checkoutPath,
    gcbCompose: composePath,
    gcbService: 'gcb',
  })
  const connection = client(host.socketPath)
  try {
    const answer = await connection.request({ op: 'deploy.versions', args: {} })
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.result ?? '', /gcb-host: gcb 0\.12\.3/u)
    const calls = await readFile(path.join(host.root, 'calls.log'), 'utf8')
    assert.match(
      calls,
      new RegExp(`compose -f ${composePath.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')} `, 'u'),
    )
    assert.doesNotMatch(calls, /--env-file/u)
    assert.equal(
      await readFile(envRecord, 'utf8'),
      `GCB_SOCKET_DIR=${await realpath(socketDirectory)} GCB_DEPLOY_DIR=${deployDirectory} OTHER=ambient-other THIRD=ambient-third\n`,
    )
  } finally {
    connection.close()
    await broker.close()
    for (const [name, value] of [
      ['GCB_SOCKET_DIR', previousSocket],
      ['GCB_DEPLOY_DIR', previousDeploy],
      ['OTHER', previousOther],
      ['THIRD', previousThird],
    ] as const) {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
  }
})
