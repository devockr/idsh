import { strict as assert } from 'node:assert'
import type { PathLike } from 'node:fs'
import fs, { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

import { atomicReplace } from './atomic-replace.mts'

const makeDirectory = (): Promise<string> => mkdtemp(path.join(tmpdir(), 'atomic-replace-'))

const withDirectory = async (run: (directory: string) => Promise<void>): Promise<void> => {
  const directory = await makeDirectory()
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

void test('atomicReplace replaces a regular file with one rename', async t => {
  await withDirectory(async directory => {
    const target = path.join(directory, 'package.json')
    const operations: [string, string][] = []
    const originalRename = fs.rename
    t.mock.method(fs, 'rename', async (from: PathLike, to: PathLike) => {
      operations.push([String(from), String(to)])
      return originalRename(from, to)
    })
    await writeFile(target, 'old\n')
    await atomicReplace(target, async staging => {
      await writeFile(staging, 'new\n')
    })
    assert.equal(await readFile(target, 'utf8'), 'new\n')
    assert.deepEqual(await readdir(directory), ['package.json'])
    assert.deepEqual(operations, [[`${target}.sync`, target]])
  })
})

void test('atomicReplace keeps a regular file intact when writing fails', async () => {
  await withDirectory(async directory => {
    const target = path.join(directory, 'package.json')
    await writeFile(target, 'old\n')
    await assert.rejects(
      atomicReplace(target, async staging => {
        await writeFile(staging, 'partial\n')
        throw new Error('boom')
      }),
      /boom/u,
    )
    assert.equal(await readFile(target, 'utf8'), 'old\n')
    assert.deepEqual(await readdir(directory), ['package.json'])
  })
})

void test('atomicReplace parks a regular file when the replacement is a directory', async () => {
  await withDirectory(async directory => {
    const target = path.join(directory, 'package')
    await writeFile(target, 'old\n')
    await atomicReplace(target, async staging => {
      await mkdir(staging)
      await writeFile(path.join(staging, 'new'), 'new\n')
    })
    assert.equal(await readFile(path.join(target, 'new'), 'utf8'), 'new\n')
    assert.deepEqual(await readdir(directory), ['package'])
  })
})

void test('atomicReplace still parks and replaces a directory', async () => {
  await withDirectory(async directory => {
    const target = path.join(directory, 'package')
    await mkdir(target)
    await writeFile(path.join(target, 'old'), 'old\n')
    await atomicReplace(target, async staging => {
      await mkdir(staging)
      await writeFile(path.join(staging, 'new'), 'new\n')
    })
    assert.equal(await readFile(path.join(target, 'new'), 'utf8'), 'new\n')
    assert.deepEqual(await readdir(directory), ['package'])
  })
})
