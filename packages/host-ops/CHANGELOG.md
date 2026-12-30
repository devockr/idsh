# @idsh/host-ops

## 0.5.1

### Patch Changes

- [#227](https://github.com/devockr/idsh/pull/227) [`81073e1`](https://github.com/devockr/idsh/commit/81073e1914720e746e31ace58b036870603b827e) Thanks [@renovate](https://github.com/apps/renovate)! - Correct the plugins' dsh peer ranges

  Only untagged and rc dsh releases are supported. Remove the alpha clauses (and the cordis
  prerelease clauses they required) from `@idsh/forge-gcb`, `@idsh/host-ops`, `@idsh/mobile` and
  `@idsh/privileged-ui`, and declare `@idsh/remote-access`'s range from the lines it works with:
  0.2.3, 0.3.0-rc.1 and 0.4.0-rc.1.

## 0.5.0

### Minor Changes

- [#183](https://github.com/devockr/idsh/pull/183) [`f60a014`](https://github.com/devockr/idsh/commit/f60a014cc5cd22d8df61743b8ea0639cbb477899) Thanks [@JounQin](https://github.com/JounQin)! - Build a complete dev image from a PR's root surface when the person chooses the source root: build the source Dockerfile's base into a temporary tag, build `:dev` from it, and remove the temporary tag while leaving `:base` on main. The confirmation names that the source's Dockerfile/entrypoint/tools run as root in the deployed container, the broker requires an explicit `rootIncludesBase` acknowledgement so an older plugin's legacy confirmation cannot trigger a base rebuild, and only a PR with a human approval on its current head is allowed. Approval is read through an explicit host-side gcb socket outside the deployment checkout (`--gcb-socket`), using each reviewer's latest review and the checkout's origin; the gcb action result, timeout and truncation are checked before trusting its output. The temporary base is labelled for the next image sweep, and the result reports cleanup failures.

- [#216](https://github.com/devockr/idsh/pull/216) [`2268c2f`](https://github.com/devockr/idsh/commit/2268c2f8069e440b08b203b514514f9a1b6f1f9d) Thanks [@JounQin](https://github.com/JounQin)! - `gcb.authorize` accepts `public: true` to run the public-read OAuth App device flow, replacing
  `public.refresh` under its own lock, and the confirmation names that distinct token.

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

## 0.4.4

### Patch Changes

- [#161](https://github.com/devockr/idsh/pull/161) [`8e9d2bf`](https://github.com/devockr/idsh/commit/8e9d2bf6048fd52dc385f5f8f5885548f21c77c1) Thanks [@JounQin](https://github.com/JounQin)! - Clear the remaining lint warnings: rename shadowed locals, return values from `.then()` handlers,
  parallelise independent file reads, and turn off `no-await-in-loop` in the oxlint config because
  every remaining hit is deliberate sequencing. No behaviour changes.

## 0.4.3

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

## 0.4.2

### Patch Changes

- [#151](https://github.com/devockr/idsh/pull/151) [`23276bd`](https://github.com/devockr/idsh/commit/23276bdcc0a4552cc93d7a75ca51cec3c50261f0) Thanks [@JounQin](https://github.com/JounQin)! - Accept the dsh 0.3.0 line in the plugins' peer ranges

  `@deepseek-ai/dsh@0.3.0-rc.1` — the line the image now pins — fell outside every declared range, so the
  image would have refused to install its own plugins. Each `@deepseek-ai/dsh-*` peer gets the 0.3.0
  clause the convention asks for, and the image is bumped in the same changeset because it bakes the
  versions that carry them.

## 0.4.1

### Patch Changes

- [#142](https://github.com/devockr/idsh/pull/142) [`bad1d39`](https://github.com/devockr/idsh/commit/bad1d390de1927b93a6a40a0c8b03de9b333d442) Thanks [@renovate](https://github.com/apps/renovate)! - Allow the `@deepseek-ai/dsh` 0.2.2 prerelease line in the peer ranges (`^0.2.2-rc.0`), so the
  plugins can be installed into an image running `dsh 0.2.2-rc.3`.

## 0.4.0

### Minor Changes

- [#125](https://github.com/devockr/idsh/pull/125) [`f32df58`](https://github.com/devockr/idsh/commit/f32df58930453ffbaf45f3325ea5e52f87b22a37) Thanks [@JounQin](https://github.com/JounQin)! - `gcb.authorize` runs the credential broker's device flow on the host, with the device-flow code
  streamed into a followable job log and confirmation required. With gcb-host 0.9.0 the replacement is
  serialized with the daemon through `user.refresh.lock`, so a running sidecar needs no stop. A flow
  that fails before the replacement leaves the previous token in place; a timeout can fire after the
  replacement has already happened, in which case the new token is already installed.

## 0.3.0

### Minor Changes

- [#100](https://github.com/devockr/idsh/pull/100) [`d2176ab`](https://github.com/devockr/idsh/commit/d2176abcb900adc0fcc69d82bd16b8b4088af8f8) Thanks [@JounQin](https://github.com/JounQin)! - The broker's table is asked for again every minute, and the tools are replaced when it changed. A
  broker upgrade used to need a container recreate even when the plugin itself had not changed — the
  table was read once at load — so a new operation stayed invisible until the whole container was
  replaced. The re-read is one socket roundtrip and an unchanged table registers nothing; the new tools
  are mounted after the old ones are disposed (the registry is keyed by name, so both cannot be visible
  at once) and the old ones are put back if the new mount fails, so a bad table leaves what worked in
  place. The plugin's own disposal clears the timer, and `refreshMs` (a minute by default) sets the interval.

## 0.2.0

### Minor Changes

- [#88](https://github.com/devockr/idsh/pull/88) [`7ae99f5`](https://github.com/devockr/idsh/commit/7ae99f5ef8b036e473f67577865e6c1926166eb0) Thanks [@JounQin](https://github.com/JounQin)! - `ops.describe` is negotiated: a client that declares `{protocol}` gets `{ protocol, version, ops }` and
  a client that declares nothing gets the bare table it has always read. A newer plugin therefore
  warns — "older broker", or a different protocol number — instead of an older plugin losing every host
  tool against a newer broker, which is what a one-way change to the answer would have caused.

### Patch Changes

- [#92](https://github.com/devockr/idsh/pull/92) [`b368a95`](https://github.com/devockr/idsh/commit/b368a950ecde7e320e9df01e0007ff7253733071) Thanks [@git-credential-broker](https://github.com/apps/git-credential-broker)! - The confirmation question is built from blocks instead of one formatted string, so an operation with
  no arguments no longer shows `{}` where its arguments would be — a question reads "Run
  deploy.recreate on the host?" followed by the resolved source, when there is one, and the instruction
  to choose Run. A typed reply is still not an approval.

## 0.1.1

### Patch Changes

- [#85](https://github.com/devockr/idsh/pull/85) [`d07da5b`](https://github.com/devockr/idsh/commit/d07da5be7a2b1f97fb0c49fb6181da4c0b736f85) Thanks [@JounQin](https://github.com/JounQin)! - Read the job registry through cordis's injection-free accessor, `ctx.get('jobs')`: `ctx.jobs` needs
  `jobs` in `inject`, and `inject` gates loading, so a required injection would keep the plugin from
  loading at all. The registry ships with dsh (`dsh-base` loads `@deepseek-ai/dsh-jobs-local`), so it is
  treated as present — a deployment without it is not supported: its first background deploy fails
  instead of silently dropping to a synchronous path.

  Before this, every tool call failed with `cannot get property "jobs" without inject`: the registry is
  provided from a sibling fiber, which the property read cannot see.

## 0.1.0

### Minor Changes

- [#63](https://github.com/devockr/idsh/pull/63) [`60ea040`](https://github.com/devockr/idsh/commit/60ea040137ee53cc812386aacfa0be9a1cbc13f3) Thanks [@JounQin](https://github.com/JounQin)! - Add `deploy.recreate`: one fixed `docker compose up -d --no-build` in the configured checkout, marked
  `confirm` in the table. The plugin now asks the person inside the tool call before any such operation
  and treats anything but an explicit "Run" as no.

- [#58](https://github.com/devockr/idsh/pull/58) [`b76a1bb`](https://github.com/devockr/idsh/commit/b76a1bbc424e4797d961527e7722b593452862f6) Thanks [@JounQin](https://github.com/JounQin)! - Add the agent-facing half of the host broker: the plugin asks it for the operation table at load
  time and registers one dsh tool per operation, so whatever the broker advertises reaches the agent
  without a host credential in the container. The tool names are mapped to the providers'
  `[a-zA-Z0-9_-]` alphabet (`idsh_log_tail`), while the call still goes to the broker as `log.tail`.

- [#72](https://github.com/devockr/idsh/pull/72) [`636c7ca`](https://github.com/devockr/idsh/commit/636c7cabe2998ce1826024d577597751e29fcc64) Thanks [@JounQin](https://github.com/JounQin)! - `deploy.build` and `deploy.main` run as dsh background jobs when the host has a job registry: the
  tool answers with a job id at once, the broker's build log streams into the job's output ring (the UI
  follows it, `job_output` reads it), and an interrupted tool call no longer loses the deployment.
  Each build writes its own `build-<log>.log`, so a job follows only its own call's output. Streaming
  needs a broker whose table declares `log`: against an older broker the operations stay synchronous
  (no background job, the answer is the tool result), which is the pre-existing behaviour rather than
  a regression. Mount the broker's state directory at `/run/idsh-host-state` for the log; `statePath`
  overrides it.

- [#84](https://github.com/devockr/idsh/pull/84) [`7c3ccc2`](https://github.com/devockr/idsh/commit/7c3ccc28f6a8e72a0c2aa3418843051e4c33e0e2) Thanks [@JounQin](https://github.com/JounQin)! - `deploy.build` and `deploy.main` now carry a `preview`: the new read-only `deploy.source` resolves
  the request — the branch tip, and the `main` sha the build pins — before the person is asked, so the
  confirmation shows a commit rather than `{"pr": 82}`. `deploy.source` also answers with `main`
  alone, which is what `deploy.main` builds, and checks the whole request with the functions the
  build runs, so a `log` id or a `pr`/`sha` pair the build would refuse is refused before the
  question. A preview that cannot resolve is the error the person sees: no question is asked and the
  operation is never called.

### Patch Changes

- [#64](https://github.com/devockr/idsh/pull/64) [`556b592`](https://github.com/devockr/idsh/commit/556b5925d32dc5bed747bbdfd16fe0d334a2fc37) Thanks [@JounQin](https://github.com/JounQin)! - Add `deploy.build`: resolve a PR head or an origin branch tip with `git ls-remote` (fetching first, so
  a stale checkout still works), pin `main` to the sha resolved at the same moment, clone into a fresh
  temporary directory and replace the six root-surface files with main's, then build `:dev` in the base
  image with `--entrypoint`/`--user`. Images it produces carry `--label idsh.keep=1`, so a prune keeps
  them; separately, the image the container was running before the build is recorded in
  `<stateDir>/rollback` — its manifest digest when it was pulled, its id otherwise — as the rollback
  target. The plugin waits for the operation's own `timeoutMs`; the build log lands in
  `<stateDir>/build.log`.

- [#70](https://github.com/devockr/idsh/pull/70) [`77c0768`](https://github.com/devockr/idsh/commit/77c07688685e3852ec9f8bbdbe2627f7d57f5f6d) Thanks [@JounQin](https://github.com/JounQin)! - A destructive operation is confirmed only by the "Run" option. A free-text answer is a reply, not an
  approval: the host is left untouched and the text is passed back in the error, so the assistant can
  answer the question and ask again instead of the reply disappearing.
