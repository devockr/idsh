# @idsh/image

## 0.7.0

### Minor Changes

- [#221](https://github.com/devockr/idsh/pull/221) [`a17ead0`](https://github.com/devockr/idsh/commit/a17ead0ad56be5d8a6568379d7351d51aba69e17) Thanks [@JounQin](https://github.com/JounQin)! - `@idsh/remote-access` gates browser sessions behind a GitHub login admitted through dsh's
  authentication registry, using the host broker's new `webAuth` operations and host-owned
  `webAuth.github` configuration (`clientId`, `clientSecret`/`clientSecretPath`, and `allowedUsers`)
  so the OAuth app secret and allowlist stay off the dsh container. The login callback URL is derived
  from dsh's advertised public URL (including any mount prefix) rather than configured on the host.
  GitHub login is optional: without `webAuth.github`, navigation stays with dsh's token flow, and the
  emergency `?token=` / `dsh-auth-` access remains available when GitHub login is enabled.

- [#223](https://github.com/devockr/idsh/pull/223) [`e63147f`](https://github.com/devockr/idsh/commit/e63147f406cd0b01ef1ab00652d286c122563a0f) Thanks [@JounQin](https://github.com/JounQin)! - Let `:dev`'s linked plugins use runtime dependencies. The dev image installs the workspace's production graph at `/opt/dsh` from the root lockfile without dsh's `@deepseek-ai/*` peers, with `shamefully-hoist` so a linked plugin — including a built checkout mounted over `/opt/dsh/packages` without its own `node_modules` — resolves its `dependencies`. `@idsh/remote-access` now declares `cookie`.

### Patch Changes

- [#227](https://github.com/devockr/idsh/pull/227) [`81073e1`](https://github.com/devockr/idsh/commit/81073e1914720e746e31ace58b036870603b827e) Thanks [@renovate](https://github.com/apps/renovate)! - Correct the plugins' dsh peer ranges

  Only untagged and rc dsh releases are supported. Remove the alpha clauses (and the cordis
  prerelease clauses they required) from `@idsh/forge-gcb`, `@idsh/host-ops`, `@idsh/mobile` and
  `@idsh/privileged-ui`, and declare `@idsh/remote-access`'s range from the lines it works with:
  0.2.3, 0.3.0-rc.1 and 0.4.0-rc.1.

## 0.6.0

### Minor Changes

- [#174](https://github.com/devockr/idsh/pull/174) [`1b88218`](https://github.com/devockr/idsh/commit/1b88218c068abb9b692cd73073e8a63d2b1c14c7) Thanks [@JounQin](https://github.com/JounQin)! - Report root-surface changes when the requested source differs from `main` on those files: the `deploy.source` preview carries them as bounded structured data with a preview identity, pinned source/main commits, and omitted counts, and the `deploy.build` confirmation lets the person choose main's root or the PR source's root for that dev preview while base/published builds keep main's. Distinguish dev root files from other root files in the source context, surface a truncated preview and restate the other-root warning from structured data, bind the root choice to the preview identity, reject symlinked control files and missing `Dockerfile.dev`, make the default replacement exact, and report both sides of root-file renames.

### Patch Changes

- [#220](https://github.com/devockr/idsh/pull/220) [`ed61276`](https://github.com/devockr/idsh/commit/ed612767a1c796e7433d724ee9e7ab760ae1b009) Thanks [@JounQin](https://github.com/JounQin)! - Accept the dsh 0.4.0 line in the plugins' peer ranges

  `@deepseek-ai/dsh@0.4.0-rc.1` — the line the image now pins — fell outside every declared range, so
  the image would have refused to install its own plugins. Mobile, privileged-ui and host-ops add the
  0.4.0 clause the convention asks for. The experimental forge package's contract changed too, so
  `@idsh/forge-gcb` moves to the grouped `ForgeProvider` contract (`status`, `actions` and `code`),
  returns a typed failure from `findByHead` instead of rejecting, and requires the 0.4.0 line instead
  of keeping the old shape. The image is bumped in the same changeset because it bakes the versions
  that carry them.

- [#195](https://github.com/devockr/idsh/pull/195) [`73d68b8`](https://github.com/devockr/idsh/commit/73d68b82e4f2561ab865c226590cb30482a07aaf) Thanks [@JounQin](https://github.com/JounQin)! - Replace the live profile manifest with a single rename so a process stop cannot leave it missing; keep directory and symlink replacement parked and restorable.

## 0.5.0

### Minor Changes

- [#167](https://github.com/devockr/idsh/pull/167) [`73195eb`](https://github.com/devockr/idsh/commit/73195eb4337338e9317e58b3213b60734f3ab3ab) Thanks [@JounQin](https://github.com/JounQin)! - Add `@idsh/forge-gcb`, a dsh forge provider that reads GitHub pull requests through `gcb gh` actions
  and replaces the stock gh-backed provider, so the change-request panel works without `gh` or a
  GitHub credential in the container. The published image installs the official change-request bundle
  and this provider, and pins `gcb-client@0.12.0` for the new read-only `gcb gh` actions.

## 0.4.1

### Patch Changes

- [#161](https://github.com/devockr/idsh/pull/161) [`8e9d2bf`](https://github.com/devockr/idsh/commit/8e9d2bf6048fd52dc385f5f8f5885548f21c77c1) Thanks [@JounQin](https://github.com/JounQin)! - Clear the remaining lint warnings: rename shadowed locals, return values from `.then()` handlers,
  parallelise independent file reads, and turn off `no-await-in-loop` in the oxlint config because
  every remaining hit is deliberate sequencing. No behaviour changes.

## 0.4.0

### Minor Changes

- [#158](https://github.com/devockr/idsh/pull/158) [`1313e52`](https://github.com/devockr/idsh/commit/1313e526ea655bc9f59edd2c9385802f8f114bc3) Thanks [@JounQin](https://github.com/JounQin)! - Let the DeepSeek account sign-in finish from a reverse-proxied page

  dsh's account callback must be a loopback http origin and the Platform refuses the same set, so a
  page served over a reverse proxy could not sign in at all. The plugin now rewrites the callback
  origin to a loopback one, shows a paste panel while the attempt waits, and replays the pasted
  callback through the Host web server, where dsh's own callback listener completes it. It works on
  a laptop and a phone without an SSH tunnel.

## 0.3.4

### Patch Changes

- [#155](https://github.com/devockr/idsh/pull/155) [`c1c3597`](https://github.com/devockr/idsh/commit/c1c35977995b2fdebea2aef35d6fff3a1bf4019d) Thanks [@JounQin](https://github.com/JounQin)! - Follow a job's log, say how long a build may take, and name the log yourself

  A release that makes the diagnostics a deployment was missing, found while deploying dsh 0.3.0.

  **The health probe sends a trusted `Host`.** dsh answers a host outside `DSH_TRUSTED_HOSTS` with 403,
  which the probe's 200/401/3xx check read as unhealthy — a serving container rolled back. The example
  sends the first trusted authority.

  **A build's log is followed, and a missing mount is reported.** `docker-compose.example.yml` mounts
  the broker's state directory at `/run/idsh-host-state`, which `host-ops` reads to follow a build;
  without it every read is empty and the job looks like it is doing nothing. A missing — or unreadable —
  mount is now named when the job starts.

  **The bound is the caller's, within a ceiling.** `deploy.build` and `deploy.main` take `timeoutMs`
  (60 s to 60 min, default 30 min) and their request bound is the ceiling, so a larger value reaches the
  build. A cold `:dev` needs it: with the base stage rebuilt the apt layer misses, and `dpkg` unpacking
  the browser libraries alone runs 12-15 minutes on four cores while the mirror answers in seconds. A
  build stopped by its bound says so, and a subprocess's own timeout keeps its own error.

  **`gcb.update` writes a log, and `--log` names it.** An update built images with nowhere to stream to,
  and `host-ops` replaced the caller's log id with the tool call's — the one name the client could look
  up afterwards was the one discarded.

## 0.3.3

### Patch Changes

- [#148](https://github.com/devockr/idsh/pull/148) [`09f67fb`](https://github.com/devockr/idsh/commit/09f67fb94fff411ea2d8964daba07ed55e1bd3c6) Thanks [@renovate](https://github.com/apps/renovate)! - chore(deps): update dependency @deepseek-ai/dsh to v0.3.0-rc.1

- [#151](https://github.com/devockr/idsh/pull/151) [`23276bd`](https://github.com/devockr/idsh/commit/23276bdcc0a4552cc93d7a75ca51cec3c50261f0) Thanks [@JounQin](https://github.com/JounQin)! - Accept the dsh 0.3.0 line in the plugins' peer ranges

  `@deepseek-ai/dsh@0.3.0-rc.1` — the line the image now pins — fell outside every declared range, so the
  image would have refused to install its own plugins. Each `@deepseek-ai/dsh-*` peer gets the 0.3.0
  clause the convention asks for, and the image is bumped in the same changeset because it bakes the
  versions that carry them.

## 0.3.2

### Patch Changes

- [#144](https://github.com/devockr/idsh/pull/144) [`257d2ae`](https://github.com/devockr/idsh/commit/257d2aeebf2d3e1ee66614ee67a49465634ad98d) Thanks [@renovate](https://github.com/apps/renovate)! - chore(deps): bump dsh v0.2.2-rc.5

## 0.3.1

### Patch Changes

- [#142](https://github.com/devockr/idsh/pull/142) [`bad1d39`](https://github.com/devockr/idsh/commit/bad1d390de1927b93a6a40a0c8b03de9b333d442) Thanks [@renovate](https://github.com/apps/renovate)! - Allow the `@deepseek-ai/dsh` 0.2.2 prerelease line in the peer ranges (`^0.2.2-rc.0`), so the
  plugins can be installed into an image running `dsh 0.2.2-rc.3`.

## 0.3.0

### Minor Changes

- [#130](https://github.com/devockr/idsh/pull/130) [`1b8a0d4`](https://github.com/devockr/idsh/commit/1b8a0d4f405337e1e93520db868af3f9e94642d0) Thanks [@JounQin](https://github.com/JounQin)! - Put `/home/app/.dsh/bin` first on `PATH`, so a tool staged under the state directory's
  `cache/<tool>/<version>` (with a `current` symlink) can be updated without rebuilding the image.
  `AGENTS.md` records the convention: link `.dsh/bin/<tool>` to `../cache/<tool>/current/bin/<tool>`.

### Patch Changes

- [#124](https://github.com/devockr/idsh/pull/124) [`3424077`](https://github.com/devockr/idsh/commit/3424077dc99f34523693b5168b5f426cd3af6b38) Thanks [@JounQin](https://github.com/JounQin)! - The entrypoint records the package-manager cache locations in user-level config — `cache` in
  `.npmrc`, `cache-folder` for Yarn Classic, `globalFolder` for Yarn 2/4 and `storeDir` in
  pnpm's `config.yaml` — inside the mounted state directory, so they survive a rebuild and a
  project's own setting still wins. A deployment that copied the compose file should add
  `COREPACK_NPM_REGISTRY` from the example, because `docker exec` does not inherit the entrypoint's
  export.

## 0.2.1

### Patch Changes

- [#110](https://github.com/devockr/idsh/pull/110) [`dd69116`](https://github.com/devockr/idsh/commit/dd691166d8b5e4dfa9c99f19bde28acdbf96119f) Thanks [@renovate](https://github.com/apps/renovate)! - chore(deps): update dependency pnpm to v12.18.0

## 0.2.0

### Minor Changes

- [#109](https://github.com/devockr/idsh/pull/109) [`7e19f30`](https://github.com/devockr/idsh/commit/7e19f3098172304ee8d9c504c4cbffd904355ace) Thanks [@renovate](https://github.com/apps/renovate)! - chore(deps): bump gcb-client v0.6.0

## 0.1.2

### Patch Changes

- [#102](https://github.com/devockr/idsh/pull/102) [`fe71843`](https://github.com/devockr/idsh/commit/fe718433ea90027a58c6a86f42d5fa5dc51cd104) Thanks [@JounQin](https://github.com/JounQin)! - The published image installs `gcb-client@0.4.0` instead of `0.2.0`. The dev image already takes the
  client from its own checkout, so it was dogfooding this version before the pin moved.

- [#100](https://github.com/devockr/idsh/pull/100) [`d2176ab`](https://github.com/devockr/idsh/commit/d2176abcb900adc0fcc69d82bd16b8b4088af8f8) Thanks [@JounQin](https://github.com/JounQin)! - The broker's table is asked for again every minute, and the tools are replaced when it changed. A
  broker upgrade used to need a container recreate even when the plugin itself had not changed — the
  table was read once at load — so a new operation stayed invisible until the whole container was
  replaced. The re-read is one socket roundtrip and an unchanged table registers nothing; the new tools
  are mounted after the old ones are disposed (the registry is keyed by name, so both cannot be visible
  at once) and the old ones are put back if the new mount fails, so a bad table leaves what worked in
  place. The plugin's own disposal clears the timer, and `refreshMs` (a minute by default) sets the interval.

## 0.1.1

### Patch Changes

- [#90](https://github.com/devockr/idsh/pull/90) [`aeb1f18`](https://github.com/devockr/idsh/commit/aeb1f18d617e0c83c5b183e3fa5f62dd5927b4f9) Thanks [@git-credential-broker](https://github.com/apps/git-credential-broker)! - The published image bakes `@idsh/host-ops` as well: `:latest` now ships the host tools
  (`idsh_deploy_*`, `idsh_broker_*`, `idsh_log_tail`, …) that only `:dev` had, so a published
  deployment can reach its host broker. Without a broker the plugin logs its "broker is down" warning
  and registers no tools, exactly as it already does on a deployment that mounts no socket. The host
  broker itself stays a host program: it is not `dsh plugin add`ed, and nothing in the image runs it.

- [#93](https://github.com/devockr/idsh/pull/93) [`8571561`](https://github.com/devockr/idsh/commit/85715614c0a409aa0ee5aa733ccdf960491feaef) Thanks [@JounQin](https://github.com/JounQin)! - The published image installs `gcb-client@0.2.0`, matching the `gcb-host` 0.2.0 the broker's daemon
  runs. `:dev` already takes its client from `code-vaults/gcb-client:dev`, so this is the released
  image catching up rather than a new capability.

## 0.1.0

### Minor Changes

- [#79](https://github.com/devockr/idsh/pull/79) [`96b81ec`](https://github.com/devockr/idsh/commit/96b81ecaa0ad07f9ecddb3671dce8129698fa97e) Thanks [@JounQin](https://github.com/JounQin)! - Bake `gcb-client` into the image and point git at the host's credential broker when its socket is
  mounted: `entrypoint.sh` runs `gcb setup` as the deployment user before dsh, so a push asks the
  host for a short-lived credential instead of the container holding one. Without the mount the setup
  is skipped and nothing changes. `docker exec … gcb probe` answers the broker's decision.

### Patch Changes

- [#56](https://github.com/devockr/idsh/pull/56) [`4678335`](https://github.com/devockr/idsh/commit/4678335a2d6e7c1c61c888aff1ec649ea798600a) Thanks [@JounQin](https://github.com/JounQin)! - Publish type declarations for the two plugins' host halves. `declaration` is on, `exports` carries a
  `types` condition (and the manifest a top-level `types`, for tooling that still reads it), and the
  `.d.ts` is in `files` — the same shape the `@deepseek-ai/dsh-*` packages ship. The image rides along
  because it pins these packages by version.

- [#59](https://github.com/devockr/idsh/pull/59) [`4e46aaa`](https://github.com/devockr/idsh/commit/4e46aaa75600c32e80d5f494f8aff69ff0982202) Thanks [@renovate](https://github.com/apps/renovate)! - chore(deps): update dependency @deepseek-ai/dsh to v0.2.1-rc.3

## 0.0.5

### Patch Changes

- [#50](https://github.com/devockr/idsh/pull/50) [`9393792`](https://github.com/devockr/idsh/commit/939379230422480492d925ce33de58a8ffb440a3) Thanks [@renovate](https://github.com/apps/renovate)! - chore(deps): update dependency @deepseek-ai/dsh to v0.2.1-rc.2

## 0.0.4

### Patch Changes

- [#48](https://github.com/devockr/idsh/pull/48) [`2aaf97b`](https://github.com/devockr/idsh/commit/2aaf97b8b4343ca2bb541d091949a756beb23dbc) Thanks [@JounQin](https://github.com/JounQin)! - The compose template publishes `15080` on loopback instead of every interface, and `DSH_TRUSTED_HOSTS`
  no longer defaults to a placeholder name. Deployments built from the template stop handing out a port
  that bypasses whatever reverse proxy sits in front of them.

  The entrypoint no longer runs `usermod -u`, which chowned the account's home directory recursively on
  every start: it walked the state directory and whatever a deployment mounted beside it before the
  server was reachable, so the delay grew with the deployment. The uid is written into `/etc/passwd`
  instead.

## 0.0.3

### Patch Changes

- [#43](https://github.com/devockr/idsh/pull/43) [`c4189cf`](https://github.com/devockr/idsh/commit/c4189cf6fe51bc46ab221128a2639df4277c3484) Thanks [@JounQin](https://github.com/JounQin)! - The package READMEs lose the YAML frontmatter they opened with. npm renders it as the first
  paragraph rather than as metadata, and nothing read those fields — the description already lives in
  each manifest — so the pages now start at the heading.

  `@idsh/image` rides along because it pins these packages by version: a release that moves them has to
  move the image's own version, which is what `release.yml` reads to decide whether to publish it.

## 0.0.2

### Patch Changes

- [#33](https://github.com/devockr/idsh/pull/33) [`54aebec`](https://github.com/devockr/idsh/commit/54aebec126394ffe7b427baddc76d1bcad51bf96) Thanks [@renovate](https://github.com/apps/renovate)! - Bake dsh `0.2.1-rc.1` instead of `0.2.1-alpha.4`, and pnpm `12.14.0` instead of `12.11.2`. Both are
  what the published image installs, so the image's own version moves with them; the three plugin
  packages move too, because `pnpm run version` writes their `dsh plugin …` lines from their manifests.

## 0.0.1

### Patch Changes

- [#31](https://github.com/devockr/idsh/pull/31) [`a78bd43`](https://github.com/devockr/idsh/commit/a78bd43625b57be7cf3c575b257c029f4595518a) Thanks [@JounQin](https://github.com/JounQin)! - Publish the image: once a release lands, `release.yml` builds `Dockerfile`'s final stage and pushes
  it to `ghcr.io/devockr/idsh` and to Docker Hub's `devockr/idsh` — tagged `latest`, the commit, and
  this version.
