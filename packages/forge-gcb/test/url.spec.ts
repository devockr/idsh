import { strict as assert } from 'node:assert'
import { test } from 'node:test'

import {
  changeRequestUrl,
  encodedPath,
  fileUrl,
  parsePullRequestUrl,
  parseRemoteUrl,
} from '../src/url.ts'

// oxlint-disable-next-line no-magic-numbers -- a commit SHA is 40 hex characters
const COMMIT = 'a'.repeat(40)

void test('remote URLs map to a lowercase host and a repository', () => {
  assert.deepEqual(parseRemoteUrl('https://GitHub.com/Some/Repo.git'), {
    host: 'github.com',
    owner: 'Some',
    name: 'Repo',
  })
  assert.deepEqual(parseRemoteUrl('git@github.com:owner/name'), {
    host: 'github.com',
    owner: 'owner',
    name: 'name',
  })
  assert.deepEqual(parseRemoteUrl('ssh://git@github.com:22/owner/name/'), {
    host: 'github.com',
    owner: 'owner',
    name: 'name',
  })
  assert.deepEqual(parseRemoteUrl('git://github.com/owner/name'), {
    host: 'github.com',
    owner: 'owner',
    name: 'name',
  })
})

void test('HTTP(S) keeps a custom port in the host identity; other transports drop theirs', () => {
  assert.deepEqual(parseRemoteUrl('https://github.com:8443/owner/name'), {
    host: 'github.com:8443',
    owner: 'owner',
    name: 'name',
  })
  assert.equal(parseRemoteUrl('https://github.com/owner'), undefined)
  assert.equal(parseRemoteUrl('https://github.com/owner/name/extra'), undefined)
})

void test('pull request URLs map to a reference and web URLs round-trip', () => {
  const url = 'https://github.com/owner/name/pull/12/files?diff=split'
  assert.deepEqual(parsePullRequestUrl(url), {
    host: 'github.com',
    owner: 'owner',
    name: 'name',
    number: 12,
  })
  assert.equal(parsePullRequestUrl('https://github.com/owner/name/pull/0'), undefined)
  const ref = {
    repository: { forge: 'github', host: 'github.com', owner: 'owner', name: 'name' },
    number: 12,
  }
  assert.equal(changeRequestUrl(ref), 'https://github.com/owner/name/pull/12')
  assert.equal(
    fileUrl(ref, COMMIT, 'dir/a file.ts'),
    `https://github.com/owner/name/blob/${COMMIT}/dir/a%20file.ts`,
  )
  assert.equal(encodedPath('a/b c'), 'a/b%20c')
})
