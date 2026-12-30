# @idsh/privileged-ui

## 0.1.3

### Patch Changes

- [#227](https://github.com/devockr/idsh/pull/227) [`81073e1`](https://github.com/devockr/idsh/commit/81073e1914720e746e31ace58b036870603b827e) Thanks [@renovate](https://github.com/apps/renovate)! - Correct the plugins' dsh peer ranges

  Only untagged and rc dsh releases are supported. Remove the alpha clauses (and the cordis
  prerelease clauses they required) from `@idsh/forge-gcb`, `@idsh/host-ops`, `@idsh/mobile` and
  `@idsh/privileged-ui`, and declare `@idsh/remote-access`'s range from the lines it works with:
  0.2.3, 0.3.0-rc.1 and 0.4.0-rc.1.

## 0.1.2

### Patch Changes

- [#220](https://github.com/devockr/idsh/pull/220) [`ed61276`](https://github.com/devockr/idsh/commit/ed612767a1c796e7433d724ee9e7ab760ae1b009) Thanks [@JounQin](https://github.com/JounQin)! - Accept the dsh 0.4.0 line in the plugins' peer ranges

  `@deepseek-ai/dsh@0.4.0-rc.1` — the line the image now pins — fell outside every declared range, so
  the image would have refused to install its own plugins. Mobile, privileged-ui and host-ops add the
  0.4.0 clause the convention asks for. The experimental forge package's contract changed too, so
  `@idsh/forge-gcb` moves to the grouped `ForgeProvider` contract (`status`, `actions` and `code`),
  returns a typed failure from `findByHead` instead of rejecting, and requires the 0.4.0 line instead
  of keeping the old shape. The image is bumped in the same changeset because it bakes the versions
  that carry them.

## 0.1.1

### Patch Changes

- [#161](https://github.com/devockr/idsh/pull/161) [`8e9d2bf`](https://github.com/devockr/idsh/commit/8e9d2bf6048fd52dc385f5f8f5885548f21c77c1) Thanks [@JounQin](https://github.com/JounQin)! - Clear the remaining lint warnings: rename shadowed locals, return values from `.then()` handlers,
  parallelise independent file reads, and turn off `no-await-in-loop` in the oxlint config because
  every remaining hit is deliberate sequencing. No behaviour changes.

## 0.1.0

### Minor Changes

- [#158](https://github.com/devockr/idsh/pull/158) [`1313e52`](https://github.com/devockr/idsh/commit/1313e526ea655bc9f59edd2c9385802f8f114bc3) Thanks [@JounQin](https://github.com/JounQin)! - Let the DeepSeek account sign-in finish from a reverse-proxied page

  dsh's account callback must be a loopback http origin and the Platform refuses the same set, so a
  page served over a reverse proxy could not sign in at all. The plugin now rewrites the callback
  origin to a loopback one, shows a paste panel while the attempt waits, and replays the pasted
  callback through the Host web server, where dsh's own callback listener completes it. It works on
  a laptop and a phone without an SSH tunnel.

## 0.0.5

### Patch Changes

- [#151](https://github.com/devockr/idsh/pull/151) [`23276bd`](https://github.com/devockr/idsh/commit/23276bdcc0a4552cc93d7a75ca51cec3c50261f0) Thanks [@JounQin](https://github.com/JounQin)! - Accept the dsh 0.3.0 line in the plugins' peer ranges

  `@deepseek-ai/dsh@0.3.0-rc.1` — the line the image now pins — fell outside every declared range, so the
  image would have refused to install its own plugins. Each `@deepseek-ai/dsh-*` peer gets the 0.3.0
  clause the convention asks for, and the image is bumped in the same changeset because it bakes the
  versions that carry them.

## 0.0.4

### Patch Changes

- [#142](https://github.com/devockr/idsh/pull/142) [`bad1d39`](https://github.com/devockr/idsh/commit/bad1d390de1927b93a6a40a0c8b03de9b333d442) Thanks [@renovate](https://github.com/apps/renovate)! - Allow the `@deepseek-ai/dsh` 0.2.2 prerelease line in the peer ranges (`^0.2.2-rc.0`), so the
  plugins can be installed into an image running `dsh 0.2.2-rc.3`.

## 0.0.3

### Patch Changes

- [#56](https://github.com/devockr/idsh/pull/56) [`4678335`](https://github.com/devockr/idsh/commit/4678335a2d6e7c1c61c888aff1ec649ea798600a) Thanks [@JounQin](https://github.com/JounQin)! - Publish type declarations for the two plugins' host halves. `declaration` is on, `exports` carries a
  `types` condition (and the manifest a top-level `types`, for tooling that still reads it), and the
  `.d.ts` is in `files` — the same shape the `@deepseek-ai/dsh-*` packages ship. The image rides along
  because it pins these packages by version.

## 0.0.2

### Patch Changes

- [#43](https://github.com/devockr/idsh/pull/43) [`c4189cf`](https://github.com/devockr/idsh/commit/c4189cf6fe51bc46ab221128a2639df4277c3484) Thanks [@JounQin](https://github.com/JounQin)! - The package READMEs lose the YAML frontmatter they opened with. npm renders it as the first
  paragraph rather than as metadata, and nothing read those fields — the description already lives in
  each manifest — so the pages now start at the heading.

  `@idsh/image` rides along because it pins these packages by version: a release that moves them has to
  move the image's own version, which is what `release.yml` reads to decide whether to publish it.

## 0.0.1

### Patch Changes

- [#27](https://github.com/devockr/idsh/pull/27) [`3b26eca`](https://github.com/devockr/idsh/commit/3b26eca1c3a79d93595241992f87a38ee7ee3705) Thanks [@JounQin](https://github.com/JounQin)! - Grant the privileged surface only to a page this deployment serves: the host half now asks dsh's
  own request gate (`connection.requestRejection`) and the browser half grants nothing until it
  answers yes, so loopback forms, IPv6 literals, default ports and the declared authorities are
  decided by the code that defines them instead of by a matcher here.
