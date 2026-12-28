---
"@idsh/image": minor
---

Let `:dev`'s linked plugins use runtime dependencies. The dev image installs the workspace's production graph at `/opt/dsh` from the root lockfile without dsh's `@deepseek-ai/*` peers, with `shamefully-hoist` so a linked plugin — including a built checkout mounted over `/opt/dsh/packages` without its own `node_modules` — resolves its `dependencies`. A `plugin-deps-fixture` and `tools/dev/check-plugin-deps.mts` verify both the linked dev image path and the published profile's packed-install path.
