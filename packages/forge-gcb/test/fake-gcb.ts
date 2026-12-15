import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

/** One request the fake gcb received. */
export interface FakeRequest {
  readonly operation: string
  readonly request: Readonly<Record<string, unknown>>
}

/** A fake `gcb` executable that answers every operation from a fixture table. */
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
const [binary, operation, flag, source] = process.argv.slice(2)
if (binary !== 'forge' || operation === undefined || flag !== '--input' || source !== '-') {
  process.stdout.write(JSON.stringify({ ok: false, error: { code: 'unsupported', message: 'bad invocation' } }))
  process.exitCode = 2
} else {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  let request
  try {
    request = JSON.parse(input)
  } catch {
    process.stdout.write(JSON.stringify({ ok: false, error: { code: 'unavailable', message: 'bad JSON request' } }))
    process.exitCode = 0
    process.exit()
  }
  appendFileSync(join(dir, 'requests.jsonl'), JSON.stringify({ operation, request }) + '\\n')
  const fixtures = JSON.parse(readFileSync(join(dir, 'fixtures.json'), 'utf8'))
  const fixture = fixtures[operation]
  if (fixture === undefined) {
    process.stdout.write(JSON.stringify({ ok: false, error: { code: 'unsupported', message: 'no fixture for ' + operation } }))
  } else {
    if (typeof fixture === 'object' && fixture !== null && typeof fixture.__delayMs === 'number') {
      await new Promise(resolve => setTimeout(resolve, fixture.__delayMs))
    }
    const envelope = typeof fixture === 'object' && fixture !== null && '__envelope' in fixture ? fixture.__envelope : fixture
    process.stdout.write(JSON.stringify(envelope))
  }
}
`

export const fakeGcb = async (fixtures: Readonly<Record<string, unknown>>): Promise<FakeGcb> => {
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
