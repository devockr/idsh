import { writeFileSync } from 'node:fs'

import { parse } from 'cookie'
import { lookup } from 'mime-types'

export const name = '@idsh/plugin-deps-probe'

export function apply() {
  const marker = process.env.PLUGIN_DEPS_PROBE_MARKER
  if (!marker) {
    throw new Error('PLUGIN_DEPS_PROBE_MARKER is not set')
  }
  writeFileSync(
    marker,
    JSON.stringify({
      cookie: parse('mode=probe; path=/').mode,
      mime: lookup('probe.txt'),
    }),
  )
}
