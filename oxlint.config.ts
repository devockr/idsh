import { defineConfig } from '@1stg/oxlint-config'
import type { OxlintConfig } from 'oxlint'

// `no-await-in-loop` is a performance hint, not a correctness rule: it cannot tell whether
// iterations are independent. Every hit in this repository was deliberate sequencing (polls,
// ordered command output, filesystem walks, tests); the few independent reads were moved to
// Promise.all and the rest only produced suppression comments. Keep the hint off here instead of
// scattering disables across the orchestrators.
const config: OxlintConfig = defineConfig({
  rules: {
    'no-await-in-loop': 'off',
  },
})

export default config
