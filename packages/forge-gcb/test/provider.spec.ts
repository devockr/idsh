import { strict as assert } from 'node:assert'
import { test } from 'node:test'

import {
  apply,
  createProvider,
  resolveOptions,
  type ChangeRequestRef,
  type ForgeContext,
  type ForgeProvider,
  type ProviderOptions,
} from '../src/index.ts'
import { fakeGcb, type FakeGcb } from './fake-gcb.ts'

const signal = new AbortController().signal
// oxlint-disable-next-line no-magic-numbers -- a commit SHA is 40 hex characters
const COMMIT = 'a'.repeat(40)
// oxlint-disable-next-line no-magic-numbers -- a commit SHA is 40 hex characters
const BASE = 'b'.repeat(40)

const ref = (number: number): ChangeRequestRef => ({
  repository: { forge: 'github', host: 'github.com', owner: 'owner', name: 'repo' },
  number,
})

const optionsFor = (
  command: string,
  overrides: Partial<ProviderOptions> = {},
): ProviderOptions => ({
  command,
  hosts: ['github.com'],
  timeoutMs: 2_000,
  maxOutputBytes: 1_000_000,
  snapshotBatchSize: 8,
  briefBatchSize: 25,
  ...overrides,
})

const withFake = async (
  fixtures: Readonly<Record<string, unknown>>,
  run: (fake: FakeGcb) => Promise<void>,
): Promise<void> => {
  const fake = await fakeGcb(fixtures)
  try {
    await run(fake)
  } finally {
    await fake.close()
  }
}

void test('configuration applies defaults and validates values', () => {
  assert.deepEqual(resolveOptions(), {
    command: 'gcb',
    hosts: ['github.com'],
    timeoutMs: 30_000,
    maxOutputBytes: 8_388_608,
    snapshotBatchSize: 8,
    briefBatchSize: 25,
  })
  assert.deepEqual(resolveOptions({ hosts: ['GitHub.com', 'github.com'], account: ' alice ' }), {
    command: 'gcb',
    hosts: ['github.com'],
    account: 'alice',
    timeoutMs: 30_000,
    maxOutputBytes: 8_388_608,
    snapshotBatchSize: 8,
    briefBatchSize: 25,
  })
  assert.throws(() => resolveOptions({ gcbCommand: ' ' }), /gcbCommand must not be empty/u)
  assert.throws(() => resolveOptions({ hosts: [] }), /at least one host/u)
  assert.throws(() => resolveOptions({ hosts: ['not a host'] }), /invalid host/u)
  assert.throws(() => resolveOptions({ timeoutMs: 0 }), /timeoutMs/u)
})

void test('provider registers through the forge service with the configured hosts', () => {
  let registered: ForgeProvider | undefined
  const ctx: ForgeContext = {
    forge: {
      register(provider: ForgeProvider): unknown {
        registered = provider
        return null
      },
    },
  }
  apply(ctx, { hosts: ['github.com'] })
  assert.equal(registered?.forge, 'github')
  assert.equal(registered?.label, 'GitHub')
  assert.deepEqual(registered?.hosts, ['github.com'])
})

void test('URL mapping only serves configured hosts', () => {
  const provider = createProvider(optionsFor('gcb'))
  assert.deepEqual(provider.repositoryFromRemote('git@github.com:owner/repo.git'), {
    forge: 'github',
    host: 'github.com',
    owner: 'owner',
    name: 'repo',
  })
  assert.equal(provider.repositoryFromRemote('git@gitlab.com:owner/repo.git'), undefined)
  assert.deepEqual(provider.changeRequestFromUrl('https://github.com/owner/repo/pull/7'), {
    repository: { forge: 'github', host: 'github.com', owner: 'owner', name: 'repo' },
    number: 7,
  })
  assert.equal(provider.changeRequestFromUrl('https://gitlab.com/owner/repo/pull/7'), undefined)
  assert.equal(provider.changeRequestUrl(ref(7)), 'https://github.com/owner/repo/pull/7')
  assert.equal(
    provider.fileUrl(ref(7), BASE, 'a b.ts'),
    `https://github.com/owner/repo/blob/${BASE}/a%20b.ts`,
  )
})

void test('fetch asks gcb snapshots and maps ordered results and per-ref failures', async () => {
  await withFake(
    {
      snapshots: {
        ok: true,
        result: {
          results: [
            { snapshot: { ref: ref(1), title: 'One' } },
            { failure: { code: 'not-found', message: 'no such pull request' } },
          ],
        },
      },
    },
    async fake => {
      const provider = createProvider(optionsFor(fake.command, { account: 'alice' }))
      const results = await provider.fetch([ref(1), ref(2)], signal)
      assert.deepEqual(results.get('github:github.com/owner/repo#1'), { ref: ref(1), title: 'One' })
      assert.deepEqual(results.get('github:github.com/owner/repo#2'), {
        code: 'not-found',
        message: 'no such pull request',
      })
      assert.deepEqual(await fake.requests(), [
        {
          operation: 'snapshots',
          request: {
            account: 'alice',
            refs: [
              {
                repository: { forge: 'github', host: 'github.com', owner: 'owner', name: 'repo' },
                number: 1,
              },
              {
                repository: { forge: 'github', host: 'github.com', owner: 'owner', name: 'repo' },
                number: 2,
              },
            ],
          },
        },
      ])
    },
  )
})

void test('an operation-level failure fails every requested ref', async () => {
  await withFake(
    {
      briefs: {
        ok: false,
        error: { code: 'unavailable', message: 'gcb unreachable' },
      },
    },
    async fake => {
      const provider = createProvider(optionsFor(fake.command))
      const results = await provider.fetchBriefs([ref(1), ref(2)], signal)
      assert.deepEqual(results.get('github:github.com/owner/repo#1'), {
        code: 'unavailable',
        message: 'gcb unreachable',
      })
      assert.deepEqual(results.get('github:github.com/owner/repo#2'), {
        code: 'unavailable',
        message: 'gcb unreachable',
      })
    },
  )
})

void test('a malformed snapshot result fails the requested refs', async () => {
  await withFake({ snapshots: { ok: true, result: { results: [] } } }, async fake => {
    const provider = createProvider(optionsFor(fake.command))
    const results = await provider.fetch([ref(1)], signal)
    assert.deepEqual(results.get('github:github.com/owner/repo#1'), {
      code: 'unavailable',
      message: 'gcb returned an invalid snapshots result',
    })
  })
})

void test('diff and fileText return their payloads and map typed failures', async () => {
  await withFake(
    {
      diff: { ok: true, result: { patch: 'diff --git a/a b/a\n' } },
      fileText: {
        ok: false,
        error: { code: 'too-large', message: 'file is too large' },
      },
    },
    async fake => {
      const provider = createProvider(optionsFor(fake.command))
      assert.equal(await provider.diff(ref(1), COMMIT, signal, BASE), 'diff --git a/a b/a\n')
      assert.deepEqual(await provider.fileText(ref(1), COMMIT, 'a.ts', signal), {
        code: 'too-large',
        message: 'file is too large',
      })
      const requests = await fake.requests()
      assert.deepEqual(requests[0]?.request, {
        ref: {
          repository: { forge: 'github', host: 'github.com', owner: 'owner', name: 'repo' },
          number: 1,
        },
        headSha: COMMIT,
        base: BASE,
      })
      assert.deepEqual(requests[1]?.request, {
        ref: {
          repository: { forge: 'github', host: 'github.com', owner: 'owner', name: 'repo' },
          number: 1,
        },
        commit: COMMIT,
        path: 'a.ts',
      })
    },
  )
})

void test('readiness maps states, auth failures and a missing gcb executable', async () => {
  await withFake(
    {
      readiness: {
        ok: true,
        result: { state: 'ready', message: null, signIn: null },
      },
    },
    async fake => {
      const provider = createProvider(optionsFor(fake.command))
      assert.deepEqual(await provider.readiness('GitHub.com', signal), {
        state: 'ready',
        message: null,
        signIn: null,
      })
      assert.equal((await provider.readiness('gitlab.com', signal)).state, 'unavailable')
    },
  )
  await withFake(
    {
      readiness: {
        ok: false,
        error: { code: 'unauthenticated', message: 'no host gh account' },
      },
    },
    async fake => {
      const provider = createProvider(optionsFor(fake.command))
      assert.deepEqual(await provider.readiness('github.com', signal), {
        state: 'unauthenticated',
        message: 'no host gh account',
        signIn: null,
      })
    },
  )
  const missing = createProvider(optionsFor('/nonexistent/forge-gcb-gcb'))
  assert.equal((await missing.readiness('github.com', signal)).state, 'tool-missing')
})

void test('findByHead returns references of the requested repository', async () => {
  await withFake(
    {
      findByHead: {
        ok: true,
        result: {
          refs: [
            {
              repository: { forge: 'github', host: 'github.com', owner: 'owner', name: 'repo' },
              number: 3,
            },
          ],
        },
      },
    },
    async fake => {
      const provider = createProvider(optionsFor(fake.command))
      assert.deepEqual(
        await provider.findByHead(
          { forge: 'github', host: 'github.com', owner: 'owner', name: 'repo' },
          'feature/x',
          signal,
        ),
        [ref(3)],
      )
      assert.deepEqual((await fake.requests())[0]?.request, {
        repository: { host: 'github.com', owner: 'owner', name: 'repo' },
        branch: 'feature/x',
      })
    },
  )
  await withFake(
    {
      findByHead: {
        ok: false,
        error: { code: 'rate-limited', message: 'slow down' },
      },
    },
    async fake => {
      const provider = createProvider(optionsFor(fake.command))
      await assert.rejects(
        provider.findByHead(
          { forge: 'github', host: 'github.com', owner: 'owner', name: 'repo' },
          'feature/x',
          signal,
        ),
        /slow down/u,
      )
    },
  )
})

void test('fetchChecks reads a single snapshot', async () => {
  await withFake(
    {
      snapshots: {
        ok: true,
        result: { results: [{ snapshot: { ref: ref(1), checksRollup: 'success' } }] },
      },
    },
    async fake => {
      const provider = createProvider(optionsFor(fake.command))
      assert.deepEqual(await provider.fetchChecks(ref(1), signal), {
        ref: ref(1),
        checksRollup: 'success',
      })
    },
  )
})

void test('read-only actions refuse without calling gcb', async () => {
  await withFake({}, async fake => {
    const provider = createProvider(optionsFor(fake.command))
    assert.deepEqual(await provider.markReady(ref(1), signal), {
      code: 'failed',
      message:
        'the gcb forge provider is read-only in this build; markReady and merge are not available yet',
    })
    assert.deepEqual(await provider.merge(ref(1), { method: 'squash', headSha: COMMIT }, signal), {
      code: 'failed',
      message:
        'the gcb forge provider is read-only in this build; markReady and merge are not available yet',
    })
    assert.deepEqual(await fake.requests(), [])
  })
})

void test('transport failures become typed failures', async () => {
  await withFake(
    { snapshots: { __delayMs: 500, ok: true, result: { results: [] } } },
    async fake => {
      const provider = createProvider(optionsFor(fake.command, { timeoutMs: 50 }))
      const results = await provider.fetch([ref(1)], signal)
      assert.equal(
        (results.get('github:github.com/owner/repo#1') as { code?: string })?.code,
        'unavailable',
      )
    },
  )
  const missing = createProvider(optionsFor('/nonexistent/forge-gcb-gcb'))
  const results = await missing.fetch([ref(1)], signal)
  assert.deepEqual(results.get('github:github.com/owner/repo#1'), {
    code: 'tool-missing',
    message: 'gcb was not found: /nonexistent/forge-gcb-gcb',
  })
})
