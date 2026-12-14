import { defineConfig } from '@1stg/simple-git-hooks'

// This repository has no commitlint configuration, so only the staged-file hook applies.
export default { 'pre-commit': defineConfig()['pre-commit'] }
