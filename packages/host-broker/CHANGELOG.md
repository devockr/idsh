# @idsh/host-broker

## 0.8.0

### Minor Changes

- [#221](https://github.com/devockr/idsh/pull/221) [`a17ead0`](https://github.com/devockr/idsh/commit/a17ead0ad56be5d8a6568379d7351d51aba69e17) Thanks [@JounQin](https://github.com/JounQin)! - `@idsh/remote-access` gates browser sessions behind a GitHub login admitted through dsh's
  authentication registry, using the host broker's new `webAuth` operations and host-owned
  `webAuth.github` configuration (`clientId`, `clientSecret`/`clientSecretPath`, and `allowedUsers`)
  so the OAuth app secret and allowlist stay off the dsh container. The login callback URL is derived
  from dsh's advertised public URL (including any mount prefix) rather than configured on the host.
  GitHub login is optional: without `webAuth.github`, navigation stays with dsh's token flow, and the
  emergency `?token=` / `dsh-auth-` access remains available when GitHub login is enabled.

## 0.7.0

### Minor Changes

- [#183](https://github.com/devockr/idsh/pull/183) [`f60a014`](https://github.com/devockr/idsh/commit/f60a014cc5cd22d8df61743b8ea0639cbb477899) Thanks [@JounQin](https://github.com/JounQin)! - Build a complete dev image from a PR's root surface when the person chooses the source root: build the source Dockerfile's base into a temporary tag, build `:dev` from it, and remove the temporary tag while leaving `:base` on main. The confirmation names that the source's Dockerfile/entrypoint/tools run as root in the deployed container, the broker requires an explicit `rootIncludesBase` acknowledgement so an older plugin's legacy confirmation cannot trigger a base rebuild, and only a PR with a human approval on its current head is allowed. Approval is read through an explicit host-side gcb socket outside the deployment checkout (`--gcb-socket`), using each reviewer's latest review and the checkout's origin; the gcb action result, timeout and truncation are checked before trusting its output. The temporary base is labelled for the next image sweep, and the result reports cleanup failures.

- [#216](https://github.com/devockr/idsh/pull/216) [`2268c2f`](https://github.com/devockr/idsh/commit/2268c2f8069e440b08b203b514514f9a1b6f1f9d) Thanks [@JounQin](https://github.com/JounQin)! - `gcb.authorize` accepts `public: true` to run the public-read OAuth App device flow, replacing
  `public.refresh` under its own lock, and the confirmation names that distinct token.

- [#197](https://github.com/devockr/idsh/pull/197) [`e8f7f88`](https://github.com/devockr/idsh/commit/e8f7f88d82a654c77e7891c4774e9752141f8430) Thanks [@JounQin](https://github.com/JounQin)! - Add `deploy.image`, the read-only preview for `deploy.recreate` and `deploy.rollback`: it reports the image id and dev build provenance labels (`idsh.source-sha`, `idsh.main-sha`, `idsh.root`), resolves a recoverable pending rollback journal without writing it, and pins the image for the confirmation. A recreate or rollback carrying that preview identity refuses to start if `:dev` or the recorded rollback target moved before execution. The check covers the broker's deployment lock; host-side builds moving `:dev` after validation are outside that guarantee and are documented in the README.

- [#174](https://github.com/devockr/idsh/pull/174) [`1b88218`](https://github.com/devockr/idsh/commit/1b88218c068abb9b692cd73073e8a63d2b1c14c7) Thanks [@JounQin](https://github.com/JounQin)! - Report root-surface changes when the requested source differs from `main` on those files: the `deploy.source` preview carries them as bounded structured data with a preview identity, pinned source/main commits, and omitted counts, and the `deploy.build` confirmation lets the person choose main's root or the PR source's root for that dev preview while base/published builds keep main's. Distinguish dev root files from other root files in the source context, surface a truncated preview and restate the other-root warning from structured data, bind the root choice to the preview identity, reject symlinked control files and missing `Dockerfile.dev`, make the default replacement exact, and report both sides of root-file renames.

### Patch Changes

- [#196](https://github.com/devockr/idsh/pull/196) [`e8d6ded`](https://github.com/devockr/idsh/commit/e8d6deddfee455af14183e22c813286f470c4348) Thanks [@JounQin](https://github.com/JounQin)! - When a build's audit line cannot be written, report the current `:dev`/`:base` tag state and leave the tag in place instead of leaving it silently staged; failed builds report their current tag state too, so the state survives a concurrent audit failure.

- [#207](https://github.com/devockr/idsh/pull/207) [`e720849`](https://github.com/devockr/idsh/commit/e72084930a941826f0e2d853df1994f7e23989c1) Thanks [@JounQin](https://github.com/JounQin)! - Add `container.file`, a read-only operation that reads one file inside the deployment container
  with the same identity dsh runs as (PUID/PGID, supplementary groups cleared, including root when
  PUID=0), with no shell or arbitrary exec, clearing inherited `NODE_OPTIONS` before the root helper
  starts. It accepts only an
  absolute path, resolves and reads it in one fixed in-container helper, refuses process- and
  kernel-state targets and non-regular files, enforces the read deadline in the container,
  preserves a UTF-8 byte-order mark, and bounds the output, validating the returned UTF-8 prefix and
  reporting truncation when bytes exceed the cap.

- [#194](https://github.com/devockr/idsh/pull/194) [`729c4d1`](https://github.com/devockr/idsh/commit/729c4d1034e75c4a40657c57bf977cac725bad88) Thanks [@JounQin](https://github.com/JounQin)! - Release expired legacy preview root inventories while keeping the expiry marker.

- [#204](https://github.com/devockr/idsh/pull/204) [`0f06c92`](https://github.com/devockr/idsh/commit/0f06c92dd75f7545c4d570fb67913c3e5821957e) Thanks [@JounQin](https://github.com/JounQin)! - Require source-root approval checks to use an explicit host-side gcb socket (`--gcb-socket`), fail closed when it cannot be resolved, and refuse a path inside the deployment checkout; keep the socket outside every dsh-writable mount (the check cannot inspect bind mounts) and fail source-root builds closed when the option is absent. The containerized broker now puts its socket in a host-only directory (`GCB_SOCKET_DIR`, default `~/.local/state/idsh-host/gcb-socket`) that `gcb` mounts read-write and `dsh` mounts read-only, so recreate and rollback keep the protected socket. Keep the directory dedicated to the socket, create it owner-only (`install -d -m 700`), configure it independently through `GCB_SOCKET_DIR` in `.env` or the environment, and refuse a group- or world-writable directory, another entry, or a non-socket entry with the configured name when `--gcb-socket` is configured. Also refuse a socket path whose socket directory or any parent is owned by another user or is group- or world-writable (sticky parents are accepted only when the socket directory already exists), keeping every path component host-controlled and outside dsh-writable mounts; move the socket only by creating the new directory, restarting the host broker, and recreating `dsh` and `gcb` together from the channel's Compose files.

- [#209](https://github.com/devockr/idsh/pull/209) [`0f72ca5`](https://github.com/devockr/idsh/commit/0f72ca5dff17c8bfba029032d0f3649b6a3ede4d) Thanks [@JounQin](https://github.com/JounQin)! - Give `gcb.update`'s detached checkout the same 60-second transfer budget as the fetch and include both transfers in the operation deadline, so a partial clone that lazily fetches during checkout does not fail at the default 10-second command timeout.

- [#210](https://github.com/devockr/idsh/pull/210) [`c068ae6`](https://github.com/devockr/idsh/commit/c068ae69b86ef8d721f964686d18163f3504c308) Thanks [@JounQin](https://github.com/JounQin)! - Refuse a GCB-only `gcb.update` when the running `dsh` mounts a different host directory at
  `/run/git-broker` or its mount cannot be read; a failed full recreate now reports when `dsh` and
  `gcb` ended up on different socket directories.

- [#187](https://github.com/devockr/idsh/pull/187) [`b0927eb`](https://github.com/devockr/idsh/commit/b0927eb3f4f727cc20a1bd413b371b3fe5ff3f38) Thanks [@JounQin](https://github.com/JounQin)! - Validate that the checkout origin is a GitHub repository before looking up PR approval, bound gcb approval replies and lookup waits, preserve origin-lookup timeouts, and keep build container-ID files on the host side before cleanup.

- [#211](https://github.com/devockr/idsh/pull/211) [`2acca80`](https://github.com/devockr/idsh/commit/2acca807fb52903b9fd0a2a83bca10f05c6ecc03) Thanks [@JounQin](https://github.com/JounQin)! - Add a comment-preserving YAML host config (`--config`), with `host.layout` preview and
  `host.layout.apply` operations that validate a host-only gcb socket directory and atomically
  update the config while keeping comments and modes. Broker-driven Compose calls use the
  configured gcb socket directory for `GCB_SOCKET_DIR`.

- [#193](https://github.com/devockr/idsh/pull/193) [`ebdf088`](https://github.com/devockr/idsh/commit/ebdf088ba598a0a3963038a64fb3546154044f67) Thanks [@JounQin](https://github.com/JounQin)! - Journal pending rollback targets before a dev build and reconcile them on the next dev build, recreate or rollback after restart, closing the crash window between tagging `:dev` and writing the final rollback record; bind the journal to a build-attempt label and stop operations on journal read/removal failures. One state directory belongs to one broker socket.

- [#188](https://github.com/devockr/idsh/pull/188) [`8a80b45`](https://github.com/devockr/idsh/commit/8a80b455c4e2db373881533e7e36b1cb596891ab) Thanks [@JounQin](https://github.com/JounQin)! - Write the explicit rollback target only after a dev build has tagged `:dev`, atomically via a temporary file, and report a write failure as a build note; failed or interrupted builds leave the previous target intact, and a failed record update skips the image sweep so the surviving target is retained. `deploy.main` passes the pre-build image directly to recreate recovery.

- [#198](https://github.com/devockr/idsh/pull/198) [`4b9be85`](https://github.com/devockr/idsh/commit/4b9be85541c451b1bc6bc7e89efd40591bff4eff) Thanks [@JounQin](https://github.com/JounQin)! - Snapshot the approved root surface outside the writable build clone and restore it after the source-controlled package scripts run and before Docker reads the recipe; resolve `deploy.source` root changes in an isolated temporary clone (using the checkout's origin URL, with relative local paths resolved against the checkout, and the global gcb Git configuration, and clearing inherited Git repository/object-location variables) so preview fetches do not write into the deployment checkout.

- [#192](https://github.com/devockr/idsh/pull/192) [`93c634b`](https://github.com/devockr/idsh/commit/93c634bc4d00dd181aee4ed8a3b4c2bcd82ec066) Thanks [@JounQin](https://github.com/JounQin)! - Split orphaned build-worker verification and removal budgets so slow name inspections cannot consume the time reserved for removal; document the source-root runtime, cache and confirmation limits.

- [#190](https://github.com/devockr/idsh/pull/190) [`e8b146a`](https://github.com/devockr/idsh/commit/e8b146a3400ff41e965a75afd4bbd4cdeb4108e0) Thanks [@JounQin](https://github.com/JounQin)! - Label package-build workers with a stable broker owner derived from the state directory and socket path and give them broker-generated names, and attempt to remove orphaned workers for that owner before the next dev build with a bounded cleanup budget, targeting only containers carrying both labels and the generated name.

## 0.6.2

### Patch Changes

- [#161](https://github.com/devockr/idsh/pull/161) [`8e9d2bf`](https://github.com/devockr/idsh/commit/8e9d2bf6048fd52dc385f5f8f5885548f21c77c1) Thanks [@JounQin](https://github.com/JounQin)! - Clear the remaining lint warnings: rename shadowed locals, return values from `.then()` handlers,
  parallelise independent file reads, and turn off `no-await-in-loop` in the oxlint config because
  every remaining hit is deliberate sequencing. No behaviour changes.

## 0.6.1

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

## 0.6.0

### Minor Changes

- [#137](https://github.com/devockr/idsh/pull/137) [`c08440e`](https://github.com/devockr/idsh/commit/c08440effa1284a0559918fc4309a5363a5f06ae) Thanks [@JounQin](https://github.com/JounQin)! - Add `docker.logs`: the bounded tail of a host container's stdout and stderr, read with the fixed
  `docker logs --tail` invocation and the same container-name validation as `docker.inspect`.

- [#133](https://github.com/devockr/idsh/pull/133) [`fa5b46a`](https://github.com/devockr/idsh/commit/fa5b46aff5f24395b69afe357a56b5c3d72f6ae6) Thanks [@JounQin](https://github.com/JounQin)! - Add `docker.ps` and `docker.inspect`: read-only projections of the host's containers (`ps` output, and
  one container's state, health, restarts, exit, OOM and image), with no exec and no arbitrary flags.

- [#138](https://github.com/devockr/idsh/pull/138) [`b01e09d`](https://github.com/devockr/idsh/commit/b01e09df2452a94d8428bf617dc18b97a2de8dd5) Thanks [@JounQin](https://github.com/JounQin)! - Add `service.status`: one systemd unit projected to `Id`, load/active/sub state, unit-file state,
  main PID and exit status, through a fixed `systemctl show --property=…` invocation.

### Patch Changes

- [#139](https://github.com/devockr/idsh/pull/139) [`a2b55c6`](https://github.com/devockr/idsh/commit/a2b55c66b9a70850bce3dae067aedfc1e1f051ba) Thanks [@JounQin](https://github.com/JounQin)! - Give the client-staging probes their own 60 s bound instead of the 10 s local-query bound; a cold
  `docker run --entrypoint gcb <client> --version` on a NAS image store exceeds 10 s and made
  `client-bin` fail after a successful client build.

## 0.5.0

### Minor Changes

- [#122](https://github.com/devockr/idsh/pull/122) [`1f3014c`](https://github.com/devockr/idsh/commit/1f3014cd334cb42486fc8cad1256c2292caba466) Thanks [@JounQin](https://github.com/JounQin)! - `deploy.build` takes `target: 'base' | 'dev'` (default `dev`). `base` rebuilds `devockr/idsh:base`
  from `main` only — it refuses `pr`/`sha`, because the root surface those builds use is main's and the
  base stage reads nothing else — carries the `idsh.keep=1` label so a host prune keeps it, and leaves
  the `:dev` tag, the rollback record and the sweep alone. A following `dev` build uses that base.

- [#129](https://github.com/devockr/idsh/pull/129) [`0087528`](https://github.com/devockr/idsh/commit/00875286225f5cc5adee574222b471fe4cc7a6b9) Thanks [@JounQin](https://github.com/JounQin)! - `deploy.versions` also probes the running sidecar (`gcb-host`) beside the client and the staged
  host app, so the three gcb versions are distinguishable in one read.

- [#128](https://github.com/devockr/idsh/pull/128) [`9c2600c`](https://github.com/devockr/idsh/commit/9c2600c47acc07431a7c7dd85275253524882d54) Thanks [@JounQin](https://github.com/JounQin)! - `deploy.versions` now also reports the staged gcb host version beside the client probe, so
  `gcb: …` is not mistaken for the version the sidecar or the staged tree runs.

- [#119](https://github.com/devockr/idsh/pull/119) [`f61c056`](https://github.com/devockr/idsh/commit/f61c0562124a5aa7d910e035bf69b095481c5fd8) Thanks [@JounQin](https://github.com/JounQin)! - `gcb.allow` edits one credential-broker allowlist entry from the session, through the staged gcb host
  CLI's typed `config allow add|remove`: the file is written by gcb's atomic replace, so the daemon
  reloads without a restart, and the entry must be an exact `owner/name` (no glob or URL). The host
  defaults to `github.com`; the operation is offered when the broker was started with `--gcb-host`,
  because it runs `<deploy-dir>/app/packages/host/bin/gcb.js` and edits
  `<deploy-dir>/config/broker.config.yml`.

- [#125](https://github.com/devockr/idsh/pull/125) [`f32df58`](https://github.com/devockr/idsh/commit/f32df58930453ffbaf45f3325ea5e52f87b22a37) Thanks [@JounQin](https://github.com/JounQin)! - `gcb.authorize` runs the credential broker's device flow on the host, with the device-flow code
  streamed into a followable job log and confirmation required. With gcb-host 0.9.0 the replacement is
  serialized with the daemon through `user.refresh.lock`, so a running sidecar needs no stop. A flow
  that fails before the replacement leaves the previous token in place; a timeout can fire after the
  replacement has already happened, in which case the new token is already installed.

- [#118](https://github.com/devockr/idsh/pull/118) [`cdb8c40`](https://github.com/devockr/idsh/commit/cdb8c405ce2809a817298c6d938629316f0592bd) Thanks [@JounQin](https://github.com/JounQin)! - `gcb.update` can rebuild the credential broker's client image from the same checkout. The daemon and
  the client were built from different places, so a deployment whose container bakes `gcb-client` (the
  dev image does) kept the old client after the daemon moved; with `--gcb-client-image <tag>` the
  operation builds both targets from the pulled commit, the client **before** the daemon image, so a
  client failure cannot leave the tag the service runs replaced. After a later failure the operation
  attempts to restore the tag when it recorded a running image — reported when it succeeds, and when
  the restore itself fails, with the image it was meant to go back to; with no recorded image, or a
  failed restore, the new tag stays. A client tag equal to the broker image is refused by canonical reference
  (`docker.io`/`library/` and an implied `latest` included), because the two builds would share a
  tag. Rebuilding idsh's dev image from the new client is `deploy.build` + `deploy.recreate`.

- [#115](https://github.com/devockr/idsh/pull/115) [`c6b5bfa`](https://github.com/devockr/idsh/commit/c6b5bfa1775b77fd10b6c28c07cbfc507b550986) Thanks [@JounQin](https://github.com/JounQin)! - `gcb.update` now updates **both halves** of the credential broker from one commit, instead of leaving
  the host-supervised one silently behind.

  A host broker runs a staged export of the commit in `app.ref`; the containerised one is rebuilt from
  the checkout. With `--gcb-host`, `gcb.update` refuses a dirty checkout (the two would otherwise run
  different code while both calling themselves updated), pins the host broker to the commit it built,
  restarts it, and only answers once the new pid reports that commit — or fails with the log to read.
  The container half is unchanged and still optional: a host-only deployment passes `--gcb-host` and no
  compose files. A checkout with local changes is refused before the pull, whichever half is being updated, so the
  image or the pin always names the commit that was built. The pull is the one network step and does not rewrite the checkout's remote: git uses its
  configuration, so ssh, HTTPS and the proxy behave exactly as they do for a manual pull. It is not
  interactive (`GIT_TERMINAL_PROMPT=0`, and `BatchMode` when the operator has not configured an ssh
  command) and bounded (60 s), because nobody is at a terminal and a network that answers nothing must
  fail rather than hold the request open.

  An update is two-phase because the two halves are separate processes: if the container recreate or
  probe fails after the host half has been pinned, the halves run different commits until `gcb.update`
  is run again. The failure answer says which half moved, and `target` (`container` or `host`) updates
  just that half — so the retry does not rebuild the half that already moved. It still pulls the
  latest commit, so it is for the case where the halves are being moved to that commit; if upstream
  advanced between the failure and the retry, a bare re-run is what converges both.

- [#132](https://github.com/devockr/idsh/pull/132) [`980405c`](https://github.com/devockr/idsh/commit/980405cf02edb08d4a5e94107eff1d4d02c8aec1) Thanks [@JounQin](https://github.com/JounQin)! - `deploy.main` accepts the main `sha` the preview showed and refuses a main that has moved since,
  instead of silently building a different commit.

- [#131](https://github.com/devockr/idsh/pull/131) [`a825e63`](https://github.com/devockr/idsh/commit/a825e635e815104433b52af050eb1d75f7bc7417) Thanks [@JounQin](https://github.com/JounQin)! - `gcb.update` stages the client it builds under the deployment state
  (`cache/gcb-client/<version>`, a `current` symlink, and `bin/gcb`), so a client-only update reaches a
  running dsh without rebuilding the image or recreating the container.

### Patch Changes

- [#120](https://github.com/devockr/idsh/pull/120) [`f85d5e1`](https://github.com/devockr/idsh/commit/f85d5e10afe77c827fdaf600edd0fd6540be63f0) Thanks [@JounQin](https://github.com/JounQin)! - The audit log is opened nonblocking and bounded, and refuses anything that is not a regular file,
  so a FIFO cannot hang the request that writes it. A record is appended, never rewritten: a failed
  append fails the request and leaves earlier records (including ones another broker appended)
  untouched.

- [#121](https://github.com/devockr/idsh/pull/121) [`1cc16d7`](https://github.com/devockr/idsh/commit/1cc16d736bbe860fbe9bca43d85cfe05b4e62c14) Thanks [@JounQin](https://github.com/JounQin)! - `gcb.update` no longer depends on the checkout's current branch: it fetches `origin` and detaches at
  `origin/main` before building, so a checkout left on a deleted branch updates instead of failing with
  `no such ref was fetched`.

## 0.4.0

### Minor Changes

- [#105](https://github.com/devockr/idsh/pull/105) [`ca2103c`](https://github.com/devockr/idsh/commit/ca2103cbcd8b022aeae65c7ab4584b8ed4b58612) Thanks [@JounQin](https://github.com/JounQin)! - The deploy operations merge a tracked `docker-compose.broker.yml` when the checkout has one: base,
  broker, then the channel overlay. A deployment that runs the credential broker in a container keeps
  its definition in that file, shared by the dev and production channels; one that supervises the
  broker elsewhere simply has no such file, and the pair of files it used before still applies.

- [#106](https://github.com/devockr/idsh/pull/106) [`e1d55cd`](https://github.com/devockr/idsh/commit/e1d55cd724953f995a5785e78824f7e506db0b94) Thanks [@JounQin](https://github.com/JounQin)! - `deploy.versions` answers what the deployment is actually running — the container's state, its image
  and creation time, and the `dsh` and `gcb` versions inside it — in one read-only call. The probes are
  fixed: the broker exposes no arbitrary exec, so "inspect the deployment" is a declared operation
  rather than a shell, and an image without `gcb` says so instead of failing the read.

- [#108](https://github.com/devockr/idsh/pull/108) [`0b6f539`](https://github.com/devockr/idsh/commit/0b6f539a3558925787646780ca200c5086d7330b) Thanks [@JounQin](https://github.com/JounQin)! - A recreate verifies what it created. Success is compose exiting 0 and the container it started
  running with `health=healthy`: a non-zero `up` fails the recreate even when a container looks fine,
  a container with no health status at all counts as failed, and a container that exits, dies,
  restarts in a loop or reports `unhealthy` ends the wait at once instead of burning the window.
  One that is merely starting is watched.

  A no-op `up` is a success, not a failure: a profile-only change, or re-shipping an unchanged `main`,
  leaves a bind-mounted container alone and is reported as unchanged.

  On failure the deployment is restored to the image it was running — `deploy.main` to the image
  recorded before its build, `deploy.recreate` to the image it found, and a first deploy to the
  recorded file — and the rescue counts when the deployment runs that image again and is healthy.
  A tag moved back to the image already running therefore restores it without replacing the container.
  The one case deliberately left alone is a failed `up` that did not touch a healthy container:
  restoring the image already running could only reproduce it. Every op also checks that the deployment runs the image it was
  supposed to: `deploy.main` the id it just built, `deploy.recreate` the current `devockr/idsh:dev`,
  `deploy.rollback` the image it was asked to restore — a compose file that starts something else is
  reported, not counted as a rescue. `deploy.rollback` verifies its own result the same way but cannot
  roll back further.

  None of it can be reported to the caller (the session's container is what was replaced), so each
  outcome is written to `compose.log`, with parsed docker reads answering from stdout only so a
  wrapper's warning cannot become an id, a state or a rollback target. `docker-compose.example.yml`
  now carries the health check this requires.

## 0.3.0

### Minor Changes

- [#99](https://github.com/devockr/idsh/pull/99) [`dd432be`](https://github.com/devockr/idsh/commit/dd432be781a9cc15f76cbb9eaead231cb1ec7cdf) Thanks [@JounQin](https://github.com/JounQin)! - `run` joins the table: one declared, read-only binary per call — `ping`, `dig`, `traceroute`,
  `ip addr/route/neigh`, `ss`, `df`, `free`, `uptime` — with an argv parsed against the declaration
  instead of a shell, so an undeclared binary, an undeclared flag, a missing flag value or an extra
  positional is `bad-argument` rather than something the host runs. `dryRun: true` answers the verdict
  without executing, and the operation is `confirm: true`: a person is asked before a program starts on
  the host. No declaration takes a filesystem path yet, so the race-safe path guard arrives with the
  first one that does.

### Patch Changes

- [#94](https://github.com/devockr/idsh/pull/94) [`8b5773b`](https://github.com/devockr/idsh/commit/8b5773b919f707ca1897f92e1cf6c305d7594226) Thanks [@JounQin](https://github.com/JounQin)! - `broker.update` decides how it was installed by comparing the running entry with `--checkout`, and
  that comparison is now made on resolved paths: both sides go through `realpath`, a path that no
  longer exists is named through its nearest existing ancestor, a symlink whose target is gone is
  followed by the target it names, and `..` is matched as a path segment rather than a string prefix. A
  checkout reached through a symlink (the deployment's `/var/services/…` against a process that
  resolved to `/volume1/…`), or a rebuild that cleaned `lib/`, is therefore recognised as the checkout
  it is instead of refusing with "cannot tell which npm prefix … belongs to" — and a child directory
  named `..build` stays inside it. The resolution is asynchronous: the broker answers every request
  from one event loop, so a synchronous lookup on a filesystem that stopped answering would stall all
  of them, not only this operation.

## 0.2.0

### Minor Changes

- [#88](https://github.com/devockr/idsh/pull/88) [`7ae99f5`](https://github.com/devockr/idsh/commit/7ae99f5ef8b036e473f67577865e6c1926166eb0) Thanks [@JounQin](https://github.com/JounQin)! - `ops.describe` is negotiated: a client that declares `{protocol}` gets `{ protocol, version, ops }` and
  a client that declares nothing gets the bare table it has always read. A newer plugin therefore
  warns — "older broker", or a different protocol number — instead of an older plugin losing every host
  tool against a newer broker, which is what a one-way change to the answer would have caused.

## 0.1.0

### Minor Changes

- [#70](https://github.com/devockr/idsh/pull/70) [`77c0768`](https://github.com/devockr/idsh/commit/77c07688685e3852ec9f8bbdbe2627f7d57f5f6d) Thanks [@JounQin](https://github.com/JounQin)! - Add `broker.status` (version, pid, start time, socket, audit file, checkout) and `broker.update`:
  the broker pulls and builds itself from `--checkout` (`git pull`, `pnpm install`,
  `pnpm --filter @idsh/host-broker build`), or installs the published package when it has no checkout,
  then exits so its supervisor starts the new build. A failed step is the answer, not a silent no-op,
  and no deployment can overlap the update.

- [#64](https://github.com/devockr/idsh/pull/64) [`556b592`](https://github.com/devockr/idsh/commit/556b5925d32dc5bed747bbdfd16fe0d334a2fc37) Thanks [@JounQin](https://github.com/JounQin)! - Add `deploy.build`: resolve a PR head or an origin branch tip with `git ls-remote` (fetching first, so
  a stale checkout still works), pin `main` to the sha resolved at the same moment, clone into a fresh
  temporary directory and replace the six root-surface files with main's, then build `:dev` in the base
  image with `--entrypoint`/`--user`. Images it produces carry `--label idsh.keep=1`, so a prune keeps
  them; separately, the image the container was running before the build is recorded in
  `<stateDir>/rollback` — its manifest digest when it was pulled, its id otherwise — as the rollback
  target. The plugin waits for the operation's own `timeoutMs`; the build log lands in
  `<stateDir>/build.log`.

- [#66](https://github.com/devockr/idsh/pull/66) [`2e2afde`](https://github.com/devockr/idsh/commit/2e2afdef9a9f5d71c35a8ef490a4acf6e75903ca) Thanks [@JounQin](https://github.com/JounQin)! - Add `deploy.main`: resolve the tip of `origin/main`, build it as `:dev` with the same root-surface
  pin as `deploy.build`, record the previous image for `deploy.rollback`, and recreate the container
  from the new image in the same call — acknowledged first, with the compose detached 500 ms later,
  under the deployment lock.

- [#83](https://github.com/devockr/idsh/pull/83) [`8653f42`](https://github.com/devockr/idsh/commit/8653f4255052d2dc6b76b87d022797b384fec90e) Thanks [@JounQin](https://github.com/JounQin)! - A `deploy.build`/`deploy.main` now retires the images earlier builds left behind: after the build it
  removes every image labelled `idsh.keep=1` that is neither the one it just produced nor the recorded
  rollback target. The label still keeps a locally built target through the host's `docker image
  prune -a --filter 'label!=idsh.keep=1'`; what changes is that the exemption is bounded by the broker
  instead of relying on an operator. After a build at most two such images stay on disk, and a sweep
  that cannot finish leaves the rest for the next build: one whose `docker image rm` fails stays where
  it is, a listing longer than the broker's output window removes nothing rather than sweeping the part
  it can see, an image this build produced that does not resolve is not touched (removing it would take
  the tag the recreate is about to use), and a sweep that runs out of the build's time stops where it
  stood. The build answer names which of them happened, so a sweep that finished short is visible
  instead of looking complete.

- [#63](https://github.com/devockr/idsh/pull/63) [`60ea040`](https://github.com/devockr/idsh/commit/60ea040137ee53cc812386aacfa0be9a1cbc13f3) Thanks [@JounQin](https://github.com/JounQin)! - Add `deploy.recreate`: one fixed `docker compose up -d --no-build` in the configured checkout, marked
  `confirm` in the table. The plugin now asks the person inside the tool call before any such operation
  and treats anything but an explicit "Run" as no.

- [#65](https://github.com/devockr/idsh/pull/65) [`481f972`](https://github.com/devockr/idsh/commit/481f9722749ca5873983546f563dfd8e1e9153b9) Thanks [@JounQin](https://github.com/JounQin)! - Add `deploy.rollback`: retag `:dev` to the image recorded in `<stateDir>/rollback` before the last
  build — the manifest digest when it was pulled, the id otherwise — and recreate from it. A missing,
  empty, non-image or multi-line target is refused before anything is queued (the read-only
  `docker image inspect` is that check); an image removed after it fails the deferred tag, which is
  written to `compose.log` and stops the compose.

  Builds, recreates and rollbacks now share one deployment lock: a build cannot retag `:dev` while a
  recreate's compose is starting, and a rollback's tag cannot land under a running build. An operation that
  finds another deployment running answers `unavailable` (stop it or wait, then run again) instead of
  queueing; one whose answer times out is stopped, so it cannot finish its work behind the answer.

- [#82](https://github.com/devockr/idsh/pull/82) [`e8e6280`](https://github.com/devockr/idsh/commit/e8e62806c4881b21f217d4ce51b8ffdee3d92d82) Thanks [@JounQin](https://github.com/JounQin)! - Add `gcb.update`: rebuild the credential broker from its own checkout — `git pull`, then
  `docker build --target host` with the image its compose names — recreate only that service with
  `--no-build --pull never --wait`, and probe it through the deployment's own client. `--gcb-compose`
  takes one or more files, comma-separated (a base file plus an overlay), and `--gcb-service` (default
  `gcb`) names the broker inside them; both are validated at boot and against `config --services`.
  It asks the person first, runs under the deployment lock, and refuses a service that declares more
  than one container.

- [#55](https://github.com/devockr/idsh/pull/55) [`dd79783`](https://github.com/devockr/idsh/commit/dd79783829339e6e57ece77b05cea173200708b3) Thanks [@JounQin](https://github.com/JounQin)! - Add the first slice of the host broker: the unix-socket protocol, `log.tail`, `proc.read`,
  `disk.usage`, `ops.describe`, rate limiting and an audit log. The dsh plugin that consumes it, and
  `run(binary, argv)`, are not in this release.

- [#62](https://github.com/devockr/idsh/pull/62) [`46f72f6`](https://github.com/devockr/idsh/commit/46f72f6223c3312bb5be79d9f90f054d727099d9) Thanks [@JounQin](https://github.com/JounQin)! - Add `deploy.status` and `deploy.log`: the broker inspects the deployment container through one
  fixed `docker` invocation — no shell and no caller-supplied argv — with `--container` and
  `--docker` for hosts where either differs.

- [#68](https://github.com/devockr/idsh/pull/68) [`beafce8`](https://github.com/devockr/idsh/commit/beafce8e207fbbfb916df9df1f3913fa490976c2) Thanks [@JounQin](https://github.com/JounQin)! - Add `net.sockets`: the host's listening sockets (`ss -tulpn`) and its TCP/UDP connections
  (`ss -tunp`), one `## <table>` section each; `what` picks `listen`, `connections` or `all` (the
  default). The `ss` client is resolved from the usual locations with a `PATH` fallback, and `--ss`
  overrides it.

- [#67](https://github.com/devockr/idsh/pull/67) [`7f48ec5`](https://github.com/devockr/idsh/commit/7f48ec5e89d2c66d33ce0becc891ea688bd3ef5f) Thanks [@JounQin](https://github.com/JounQin)! - Add `net.status`: the host's addresses, routes and neighbours, read with `ip -br` — `what` picks
  `addr`, `route`, `neigh` or `all` (the default), and each table is its own section. `route` reads
  both address families (`ip -4 -br route` and `ip -6 -br route`), labelled, because `ip route`
  alone is IPv4 and a dual-stack LAN needs both; a host that cannot answer one family fails the
  request rather than returning a partial table. The client is resolved the way the deployment's
  `ip` is installed (the first of `/usr/bin/ip`, `/usr/sbin/ip`, `/sbin/ip`, `/bin/ip`), and
  `--ip` overrides it.

- [#69](https://github.com/devockr/idsh/pull/69) [`861c00a`](https://github.com/devockr/idsh/commit/861c00a96e4617cfea51bf8b914471d030cd4ced) Thanks [@JounQin](https://github.com/JounQin)! - Add `proc.list`: the process table, read from `/proc/<pid>` (never the environment or the argv),
  sorted by resident set and capped at `lines` (default 20, at most 100) — pid, parent, state, RSS in
  KiB and the command name, one row each.

- [#84](https://github.com/devockr/idsh/pull/84) [`7c3ccc2`](https://github.com/devockr/idsh/commit/7c3ccc28f6a8e72a0c2aa3418843051e4c33e0e2) Thanks [@JounQin](https://github.com/JounQin)! - `deploy.build` and `deploy.main` now carry a `preview`: the new read-only `deploy.source` resolves
  the request — the branch tip, and the `main` sha the build pins — before the person is asked, so the
  confirmation shows a commit rather than `{"pr": 82}`. `deploy.source` also answers with `main`
  alone, which is what `deploy.main` builds, and checks the whole request with the functions the
  build runs, so a `log` id or a `pr`/`sha` pair the build would refuse is refused before the
  question. A preview that cannot resolve is the error the person sees: no question is asked and the
  operation is never called.
