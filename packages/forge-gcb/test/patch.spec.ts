import { strict as assert } from 'node:assert'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

void test('the bundle patch replaces the stock GitHub provider', async () => {
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.match(
    patch,
    /- id: forge-github\n {2}name: '@deepseek-ai\/dsh-experimental-forge-github'\n {2}disabled: true/u,
  )
  assert.match(patch, /- insert:\n {4}- id: forge-gcb\n {6}name: '@idsh\/forge-gcb'/u)
})
