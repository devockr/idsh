# @idsh/remote-access

## 0.1.0

### Minor Changes

- [#221](https://github.com/devockr/idsh/pull/221) [`a17ead0`](https://github.com/devockr/idsh/commit/a17ead0ad56be5d8a6568379d7351d51aba69e17) Thanks [@JounQin](https://github.com/JounQin)! - `@idsh/remote-access` gates browser sessions behind a GitHub login admitted through dsh's
  authentication registry, using the host broker's new `webAuth` operations and host-owned
  `webAuth.github` configuration (`clientId`, `clientSecret`/`clientSecretPath`, and `allowedUsers`)
  so the OAuth app secret and allowlist stay off the dsh container. The login callback URL is derived
  from dsh's advertised public URL (including any mount prefix) rather than configured on the host.
  GitHub login is optional: without `webAuth.github`, navigation stays with dsh's token flow, and the
  emergency `?token=` / `dsh-auth-` access remains available when GitHub login is enabled.

### Patch Changes

- [#227](https://github.com/devockr/idsh/pull/227) [`81073e1`](https://github.com/devockr/idsh/commit/81073e1914720e746e31ace58b036870603b827e) Thanks [@renovate](https://github.com/apps/renovate)! - Correct the plugins' dsh peer ranges

  Only untagged and rc dsh releases are supported. Remove the alpha clauses (and the cordis
  prerelease clauses they required) from `@idsh/forge-gcb`, `@idsh/host-ops`, `@idsh/mobile` and
  `@idsh/privileged-ui`, and declare `@idsh/remote-access`'s range from the lines it works with:
  0.2.3, 0.3.0-rc.1 and 0.4.0-rc.1.

- [#223](https://github.com/devockr/idsh/pull/223) [`e63147f`](https://github.com/devockr/idsh/commit/e63147f406cd0b01ef1ab00652d286c122563a0f) Thanks [@JounQin](https://github.com/JounQin)! - Let `:dev`'s linked plugins use runtime dependencies. The dev image installs the workspace's production graph at `/opt/dsh` from the root lockfile without dsh's `@deepseek-ai/*` peers, with `shamefully-hoist` so a linked plugin — including a built checkout mounted over `/opt/dsh/packages` without its own `node_modules` — resolves its `dependencies`. `@idsh/remote-access` now declares `cookie`.

## 0.0.2

### Patch Changes

- [#43](https://github.com/devockr/idsh/pull/43) [`c4189cf`](https://github.com/devockr/idsh/commit/c4189cf6fe51bc46ab221128a2639df4277c3484) Thanks [@JounQin](https://github.com/JounQin)! - The package READMEs lose the YAML frontmatter they opened with. npm renders it as the first
  paragraph rather than as metadata, and nothing read those fields — the description already lives in
  each manifest — so the pages now start at the heading.

  `@idsh/image` rides along because it pins these packages by version: a release that moves them has to
  move the image's own version, which is what `release.yml` reads to decide whether to publish it.

## 0.0.1

### Patch Changes

- [#27](https://github.com/devockr/idsh/pull/27) [`3b26eca`](https://github.com/devockr/idsh/commit/3b26eca1c3a79d93595241992f87a38ee7ee3705) Thanks [@JounQin](https://github.com/JounQin)! - First published release: the bundle that keeps a remote dsh Web profile reachable — the heartbeat
  interval that carries the UI's multiplexed WebSocket through a stall, and the interface fallback the
  entrypoint's own address overrides.
