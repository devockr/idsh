import { defineConfig } from '@1stg/simple-git-hooks'

// `runner` is explicit: detection reads the lockfile from the working directory, so a worktree or a
// shallow checkout can leave it guessing `npx`.
export default defineConfig({ runner: 'pnpm' })
