import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

/** One request the fake gcb received. */
export interface FakeRequest {
  readonly args: readonly string[]
}

/** A fixture the fake gcb answers for one command key. */
export type FakeFixture =
  | string
  | {
      readonly json?: unknown
      readonly stdout?: string
      readonly stderr?: string
      readonly exitCode?: number
      readonly delayMs?: number
    }

/** A fake `gcb` executable that answers `gcb gh` commands from a fixture table. */
export interface FakeGcb {
  readonly command: string
  requests(): Promise<readonly FakeRequest[]>
  close(): Promise<void>
}

const EXECUTABLE_MODE = 0o755

const SCRIPT = `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
if (args[0] !== 'gh') {
  process.stderr.write('the fake gcb only answers gcb gh\\n')
  process.exitCode = 2
} else {
  appendFileSync(join(dir, 'requests.jsonl'), JSON.stringify({ args }) + '\\n')
  const domain = args[1] ?? ''
  const command = args[2] ?? ''
  const key = domain === 'pr' && command === 'inspect' && args.includes('--brief')
    ? 'pr inspect --brief'
    : domain + ' ' + command
  const fixtures = JSON.parse(readFileSync(join(dir, 'fixtures.json'), 'utf8'))
  const fixture = fixtures[key]
  if (fixture === undefined) {
    process.stderr.write('no fixture for ' + key + '\\n')
    process.exitCode = 1
  } else if (typeof fixture === 'string') {
    process.stdout.write(fixture)
  } else {
    if (typeof fixture.delayMs === 'number') {
      await new Promise(resolve => setTimeout(resolve, fixture.delayMs))
    }
    if (fixture.json !== undefined) {
      process.stdout.write(JSON.stringify(fixture.json))
    } else if (typeof fixture.stdout === 'string') {
      process.stdout.write(fixture.stdout)
    }
    if (typeof fixture.stderr === 'string') {
      process.stderr.write(fixture.stderr)
    }
    if (typeof fixture.exitCode === 'number') {
      process.exitCode = fixture.exitCode
    }
  }
}
`

export const fakeGcb = async (
  fixtures: Readonly<Record<string, FakeFixture>>,
): Promise<FakeGcb> => {
  const dir = await mkdtemp(path.join(tmpdir(), 'forge-gcb-test-'))
  const command = path.join(dir, 'gcb')
  await writeFile(path.join(dir, 'fixtures.json'), JSON.stringify(fixtures))
  await writeFile(command, SCRIPT)
  await chmod(command, EXECUTABLE_MODE)
  return {
    command,
    async requests(): Promise<readonly FakeRequest[]> {
      const content = await readFile(path.join(dir, 'requests.jsonl'), 'utf8').catch(() => '')
      return content
        .split('\n')
        .filter(line => line !== '')
        .map(line => JSON.parse(line) as FakeRequest)
    },
    async close(): Promise<void> {
      await rm(dir, { recursive: true, force: true })
    },
  }
}
