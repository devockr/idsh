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
import { fakeGcb, type FakeFixture, type FakeGcb } from './fake-gcb.ts'

const signal = new AbortController().signal
// oxlint-disable-next-line no-magic-numbers -- a commit SHA is 40 hex characters
const COMMIT = 'a'.repeat(40)
// oxlint-disable-next-line no-magic-numbers -- a commit SHA is 40 hex characters
const BASE = 'b'.repeat(40)
// oxlint-disable-next-line no-magic-numbers -- a commit SHA is 40 hex characters
const REVIEWED = 'c'.repeat(40)
// oxlint-disable-next-line no-magic-numbers -- a second pull request number
const SECOND = 8

const ref = (number: number): ChangeRequestRef => ({
  repository: { forge: 'github', host: 'github.com', owner: 'owner', name: 'repo' },
  number,
})

const inspect = (overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> => ({
  number: 7,
  url: 'https://github.com/owner/repo/pull/7',
  title: 'Improve the thing',
  state: 'OPEN',
  isDraft: false,
  headRefName: 'feature',
  headRefOid: COMMIT,
  baseRefName: 'main',
  baseRefOid: BASE,
  additions: 10,
  deletions: 2,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  mergeReady: true,
  mergeMethods: ['MERGE', 'SQUASH'],
  branchUpdates: ['merge', 'rebase'],
  reviewDecision: 'APPROVED',
  author: { login: 'alice', avatarUrl: null },
  reviewers: [
    {
      kind: 'user',
      login: 'bob',
      avatarUrl: 'https://avatars/bob',
      requested: false,
      codeOwner: true,
      verdict: 'CHANGES_REQUESTED',
      reviewedSha: REVIEWED,
    },
    {
      kind: 'team',
      login: 'org/team',
      avatarUrl: null,
      requested: true,
      codeOwner: false,
      verdict: null,
      reviewedSha: null,
    },
  ],
  reviewersTruncated: false,
  checks: [
    {
      kind: 'check_run',
      name: 'CI / test',
      status: 'COMPLETED',
      conclusion: 'SUCCESS',
      url: 'https://checks/1',
      workflow: 'CI',
      startedAt: '2026-01-01T00:00:00Z',
      completedAt: '2026-01-01T00:01:00Z',
      workflowRunId: 42,
    },
    {
      kind: 'check_run',
      name: 'Lint',
      status: 'IN_PROGRESS',
      conclusion: null,
      url: null,
      workflow: null,
      startedAt: null,
      completedAt: null,
      workflowRunId: null,
    },
    { kind: 'status', name: 'legacy', state: 'FAILURE', url: 'https://status/1' },
  ],
  checksSummary: 'failure',
  checksTruncated: false,
  reviewThreads: { total: 3, unresolved: 1, truncated: false },
  canRequestReviews: false,
  canRerunChecks: true,
  closingIssues: [
    {
      repository: { owner: 'other', name: 'repo' },
      number: 2,
      title: 'Issue',
      state: 'OPEN',
      url: 'https://github.com/other/repo/issues/2',
    },
  ],
  closingIssuesTruncated: false,
  updatedAt: '2026-01-01T00:02:00Z',
  closedAt: null,
  ...overrides,
})

const brief = (overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> => ({
  number: 7,
  url: 'https://github.com/owner/repo/pull/7',
  title: 'Improve the thing',
  state: 'OPEN',
  isDraft: false,
  headRefOid: COMMIT,
  mergeable: 'MERGEABLE',
  reviewDecision: 'APPROVED',
  checksSummary: 'success',
  ...overrides,
})

const optionsFor = (
  command: string,
  overrides: Partial<ProviderOptions> = {},
): ProviderOptions => ({
  command,
  hosts: ['github.com'],
  timeoutMs: 2_000,
  maxOutputBytes: 1_000_000,
  ...overrides,
})

const withFake = async (
  fixtures: Readonly<Record<string, FakeFixture>>,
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
  })
  assert.deepEqual(resolveOptions({ hosts: ['GitHub.com', 'github.com'], account: ' alice ' }), {
    command: 'gcb',
    hosts: ['github.com'],
    account: 'alice',
    timeoutMs: 30_000,
    maxOutputBytes: 8_388_608,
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
  assert.equal(registered?.status.snapshotBatchSize, 1)
  assert.equal(registered?.status.briefs?.briefBatchSize, 1)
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
    provider.code.fileUrl(ref(7), BASE, 'a b.ts'),
    `https://github.com/owner/repo/blob/${BASE}/a%20b.ts`,
  )
})

void test('fetch calls gcb gh pr inspect and maps the GitHub-native snapshot', async () => {
  await withFake({ 'pr inspect': { json: inspect() } }, async fake => {
    const provider = createProvider(optionsFor(fake.command, { account: 'alice' }))
    const results = await provider.status.fetch([ref(7)], signal)
    const expected = {
      ref: ref(7),
      url: 'https://github.com/owner/repo/pull/7',
      title: 'Improve the thing',
      state: 'open',
      draft: false,
      author: 'alice',
      headBranch: 'feature',
      headSha: COMMIT,
      baseBranch: 'main',
      baseSha: BASE,
      additions: 10,
      deletions: 2,
      mergeability: 'mergeable',
      mergeReady: true,
      mergeMethods: ['merge', 'squash'],
      branchUpdates: ['merge', 'rebase'],
      reviewDecision: 'approved',
      reviewers: [
        {
          kind: 'user',
          login: 'bob',
          avatarUrl: 'https://avatars/bob',
          requested: false,
          codeOwner: true,
          verdict: 'changes-requested',
          reviewedSha: REVIEWED,
        },
        {
          kind: 'team',
          login: 'org/team',
          avatarUrl: null,
          requested: true,
          codeOwner: false,
          verdict: null,
          reviewedSha: null,
        },
      ],
      reviewersTruncated: false,
      canRequestReviews: false,
      checks: [
        {
          name: 'CI / test',
          state: 'success',
          url: 'https://checks/1',
          workflow: 'CI',
          startedAt: '2026-01-01T00:00:00Z',
          completedAt: '2026-01-01T00:01:00Z',
          rerun: 'actions:42',
        },
        {
          name: 'Lint',
          state: 'pending',
          url: null,
          workflow: null,
          startedAt: null,
          completedAt: null,
          rerun: null,
        },
        {
          name: 'legacy',
          state: 'failure',
          url: 'https://status/1',
          workflow: null,
          startedAt: null,
          completedAt: null,
          rerun: null,
        },
      ],
      checksRollup: 'failure',
      checksTruncated: false,
      canRerunChecks: true,
      unresolvedThreads: 1,
      threadsTruncated: false,
      closingIssues: [
        {
          repository: { forge: 'github', host: 'github.com', owner: 'other', name: 'repo' },
          number: 2,
          title: 'Issue',
          state: 'open',
          url: 'https://github.com/other/repo/issues/2',
        },
      ],
      closingIssuesTruncated: false,
      updatedAt: '2026-01-01T00:02:00Z',
      closedAt: null,
    }
    assert.deepEqual(results.get('github:github.com/owner/repo#7'), expected)
    assert.deepEqual(await fake.requests(), [
      {
        args: [
          'gh',
          'pr',
          'inspect',
          '7',
          '--repo',
          'owner/repo',
          '--host',
          'github.com',
          '--as-user=alice',
        ],
      },
    ])
  })
})

void test('fetchBriefs uses pr inspect --brief and maps the brief subset', async () => {
  await withFake({ 'pr inspect --brief': { json: brief() } }, async fake => {
    const provider = createProvider(optionsFor(fake.command))
    const briefs = provider.status.briefs
    assert.ok(briefs)
    const results = await briefs.fetchBriefs([ref(7)], signal)
    assert.deepEqual(results.get('github:github.com/owner/repo#7'), {
      ref: ref(7),
      url: 'https://github.com/owner/repo/pull/7',
      title: 'Improve the thing',
      state: 'open',
      draft: false,
      mergeability: 'mergeable',
      reviewDecision: 'approved',
      checksRollup: 'success',
    })
    assert.deepEqual(await fake.requests(), [
      {
        args: [
          'gh',
          'pr',
          'inspect',
          '7',
          '--repo',
          'owner/repo',
          '--host',
          'github.com',
          '--as-user',
          '--brief',
        ],
      },
    ])
  })
})

void test('gcb gh failures map to DSH failure codes per ref', async () => {
  await withFake(
    {
      'pr inspect': {
        exitCode: 1,
        stderr: 'error: refused [repo-not-allowed]: owner/repo is not allowed',
      },
    },
    async fake => {
      const provider = createProvider(optionsFor(fake.command))
      const results = await provider.status.fetch([ref(7), ref(SECOND)], signal)
      assert.deepEqual(results.get('github:github.com/owner/repo#7'), {
        code: 'unavailable',
        message: 'error: refused [repo-not-allowed]: owner/repo is not allowed',
      })
      assert.deepEqual(results.get('github:github.com/owner/repo#8'), {
        code: 'unavailable',
        message: 'error: refused [repo-not-allowed]: owner/repo is not allowed',
      })
    },
  )
  await withFake(
    { 'pr inspect': { exitCode: 1, stderr: 'API rate limit exceeded' } },
    async fake => {
      const provider = createProvider(optionsFor(fake.command))
      const results = await provider.status.fetch([ref(7)], signal)
      assert.deepEqual(results.get('github:github.com/owner/repo#7'), {
        code: 'rate-limited',
        message: 'API rate limit exceeded',
      })
    },
  )
  await withFake({ 'pr inspect': { stdout: 'not json' } }, async fake => {
    const provider = createProvider(optionsFor(fake.command))
    const results = await provider.status.fetch([ref(7)], signal)
    assert.match(
      String((results.get('github:github.com/owner/repo#7') as { message?: string }).message),
      /invalid answer/u,
    )
  })
})

void test('readiness maps auth status output, auth failure and a missing gcb', async () => {
  await withFake({ 'auth status': { exitCode: 0 } }, async fake => {
    const provider = createProvider(optionsFor(fake.command))
    assert.deepEqual(await provider.readiness('GitHub.com', signal), {
      state: 'ready',
      message: null,
      signIn: null,
    })
    assert.equal((await provider.readiness('gitlab.com', signal)).state, 'unavailable')
    assert.deepEqual(await fake.requests(), [
      { args: ['gh', 'auth', 'status', '--hostname', 'github.com', '--as-user'] },
    ])
  })
  await withFake(
    {
      'auth status': {
        exitCode: 1,
        stderr: 'You are not logged into any GitHub hosts. To log in, run: gh auth login',
      },
    },
    async fake => {
      const provider = createProvider(optionsFor(fake.command))
      assert.deepEqual(await provider.readiness('github.com', signal), {
        state: 'unauthenticated',
        message:
          "the gcb broker has no authorized GitHub credential for github.com; authorize the broker's person on the host",
        signIn: null,
      })
    },
  )
  await withFake(
    {
      'auth status': {
        exitCode: 1,
        stderr: 'You are not logged into any GitHub hosts. To log in, run: gh auth login',
      },
    },
    async fake => {
      const provider = createProvider(optionsFor(fake.command, { account: 'alice' }))
      assert.deepEqual(await provider.readiness('github.com', signal), {
        state: 'unauthenticated',
        message:
          'the gcb broker has no authorized GitHub credential for github.com as alice; sign in that account on the host or update the configured account',
        signIn: null,
      })
    },
  )
  await withFake(
    {
      'auth status': {
        exitCode: 1,
        stderr:
          'github.com\n  X Failed to log in to github.com account alice (keyring)\n  - The token in keyring is invalid.',
      },
    },
    async fake => {
      const provider = createProvider(optionsFor(fake.command, { account: 'alice' }))
      assert.deepEqual(await provider.readiness('github.com', signal), {
        state: 'unauthenticated',
        message:
          'the gcb broker has no authorized GitHub credential for github.com as alice; sign in that account on the host or update the configured account',
        signIn: null,
      })
    },
  )
  const missing = createProvider(optionsFor('/nonexistent/forge-gcb-gcb'))
  assert.equal((await missing.readiness('github.com', signal)).state, 'tool-missing')
})

void test('findByHead calls pr list, drops cross-repository entries and keeps the input repo', async () => {
  await withFake(
    {
      'pr list': {
        json: [
          {
            number: 7,
            headRefName: 'feature/x',
            headRefOid: COMMIT,
            isCrossRepository: false,
          },
          {
            number: 8,
            headRefName: 'feature/x',
            headRefOid: BASE,
            isCrossRepository: true,
          },
        ],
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
        [ref(7)],
      )
      assert.deepEqual((await fake.requests())[0]?.args, [
        'gh',
        'pr',
        'list',
        '--repo',
        'owner/repo',
        '--host',
        'github.com',
        '--head',
        'feature/x',
        '--state',
        'open',
        '--limit',
        '100',
        '--json',
        'number,headRefName,headRefOid,isCrossRepository',
        '--as-user',
      ])
    },
  )
  await withFake({ 'pr list': { exitCode: 1, stderr: 'rate limit exceeded' } }, async fake => {
    const provider = createProvider(optionsFor(fake.command))
    assert.deepEqual(
      await provider.findByHead(
        { forge: 'github', host: 'github.com', owner: 'owner', name: 'repo' },
        'feature/x',
        signal,
      ),
      { code: 'rate-limited', message: 'rate limit exceeded' },
    )
  })
})

void test('findByHead reports an unserved host as a failure', async () => {
  const provider = createProvider(optionsFor('gcb'))
  assert.deepEqual(
    await provider.findByHead(
      { forge: 'github', host: 'gitlab.com', owner: 'owner', name: 'repo' },
      'feature/x',
      signal,
    ),
    { code: 'unavailable', message: 'forge-gcb: this provider does not serve gitlab.com' },
  )
})

void test('diff pins the requested head and base through repo compare', async () => {
  await withFake(
    {
      'pr inspect': { json: inspect() },
      'repo compare': { stdout: 'diff --git a/a b/a\n' },
    },
    async fake => {
      const provider = createProvider(optionsFor(fake.command))
      assert.equal(await provider.code.diff(ref(7), COMMIT, signal, BASE), 'diff --git a/a b/a\n')
      const requests = await fake.requests()
      assert.deepEqual(requests[0]?.args, [
        'gh',
        'pr',
        'inspect',
        '7',
        '--repo',
        'owner/repo',
        '--host',
        'github.com',
        '--as-user',
      ])
      assert.deepEqual(requests[1]?.args, [
        'gh',
        'repo',
        'compare',
        '--repo',
        'owner/repo',
        '--host',
        'github.com',
        '--as-user',
        '--base',
        BASE,
        '--head',
        COMMIT,
      ])
    },
  )
  await withFake(
    {
      'pr inspect': { json: inspect({ headRefOid: BASE }) },
      'repo compare': { stdout: 'unused' },
    },
    async fake => {
      const provider = createProvider(optionsFor(fake.command))
      assert.deepEqual(await provider.code.diff(ref(7), COMMIT, signal), {
        code: 'stale',
        message: `the pull request head moved from ${COMMIT} to ${BASE}`,
      })
      assert.equal((await fake.requests()).length, 1)
    },
  )
})

void test('fileText calls gcb gh repo file and maps failures', async () => {
  await withFake({ 'repo file': 'export const answer = 42\n' }, async fake => {
    const provider = createProvider(optionsFor(fake.command))
    assert.equal(
      await provider.code.fileText(ref(7), COMMIT, 'dir/a.ts', signal),
      'export const answer = 42\n',
    )
    assert.deepEqual((await fake.requests())[0]?.args, [
      'gh',
      'repo',
      'file',
      '--repo',
      'owner/repo',
      '--host',
      'github.com',
      '--as-user',
      '--ref',
      COMMIT,
      '--path',
      'dir/a.ts',
    ])
  })
  await withFake(
    { 'repo file': { exitCode: 1, stderr: 'no such file or directory: not found' } },
    async fake => {
      const provider = createProvider(optionsFor(fake.command))
      assert.deepEqual(await provider.code.fileText(ref(7), COMMIT, 'missing.ts', signal), {
        code: 'not-found',
        message: 'no such file or directory: not found',
      })
    },
  )
})

void test('fetchChecks reads a full inspect snapshot', async () => {
  await withFake({ 'pr inspect': { json: inspect({ checksSummary: 'success' }) } }, async fake => {
    const provider = createProvider(optionsFor(fake.command))
    const fetchChecks = provider.status.fetchChecks
    assert.ok(fetchChecks)
    const snapshot = await fetchChecks(ref(7), signal)
    assert.equal((snapshot as { checksRollup?: string }).checksRollup, 'success')
  })
})

void test('truncated gcb gh output becomes too-large instead of partial data', async () => {
  await withFake(
    {
      'repo file': {
        stdout: 'part of the file\n',
        stderr: "warning: the action output was truncated at the broker's limit\n",
      },
    },
    async fake => {
      const provider = createProvider(optionsFor(fake.command))
      assert.deepEqual(await provider.code.fileText(ref(7), COMMIT, 'a.ts', signal), {
        code: 'too-large',
        message: 'gcb gh action output was truncated',
      })
    },
  )
})

void test('read-only actions refuse without calling gcb', async () => {
  await withFake({}, async fake => {
    const provider = createProvider(optionsFor(fake.command))
    assert.deepEqual(await provider.actions.markReady(ref(7), signal), {
      code: 'failed',
      message:
        'the gcb gh forge provider is read-only in this build; markReady and merge are not available yet',
    })
    assert.deepEqual(
      await provider.actions.merge(ref(7), { method: 'squash', headSha: COMMIT }, signal),
      {
        code: 'failed',
        message:
          'the gcb gh forge provider is read-only in this build; markReady and merge are not available yet',
      },
    )
    assert.deepEqual(await fake.requests(), [])
  })
})

void test('transport failures become typed failures', async () => {
  await withFake({ 'pr inspect': { delayMs: 500, json: inspect() } }, async fake => {
    const provider = createProvider(optionsFor(fake.command, { timeoutMs: 50 }))
    const results = await provider.status.fetch([ref(7)], signal)
    const failure = results.get('github:github.com/owner/repo#7') as {
      code?: string
      message?: string
    }
    assert.equal(failure.code, 'unavailable')
    assert.match(String(failure.message), /timed out/u)
  })
  const missing = createProvider(optionsFor('/nonexistent/forge-gcb-gcb'))
  const results = await missing.status.fetch([ref(7)], signal)
  assert.deepEqual(results.get('github:github.com/owner/repo#7'), {
    code: 'tool-missing',
    message: 'gcb was not found: /nonexistent/forge-gcb-gcb',
  })
})
