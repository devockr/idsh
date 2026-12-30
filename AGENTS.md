# AGENTS.md

The parts of this repository that are easy to get wrong. `README.md` covers what it is and how to
deploy it.

**This file is public**: no hostnames, addresses, ports, ssh commands, no reference to a file
that exists on one machine only, and none of _your own_ proxy or registry settings. Those go in
untracked local notes of your own; a public mirror is not one of them — both Dockerfiles already
default `NPM_REGISTRY` to the same npmmirror, so naming a public mirror here leaks nothing.

## Invariants

- **Compose goes through a login shell.** `${UID:?…}`/`${GID:?…}` and the proxy variables
  only exist there; a bare `sh` dies with `required variable UID is missing a value`. Otherwise
  pass them: `env UID="$(id -u)" GID="$(id -g)" docker compose …`.
- **No patching dsh.** The `sed` block that rewrote `isLoopbackHostname`, the touch CSS, the
  favicon and the composer's Enter key is gone; that behaviour comes from `packages/`. If the UI
  must behave differently, write a plugin.
- **Two images, two purposes — one base.** `Dockerfile`'s `base` target is dsh + pnpm; its final
  stage is the published image: that base plus a profile baked from the registry, installed by name
  and _strictly_ — a release that cannot ship its own plugins is not a release, so the build fails
  while one is unpublished. `Dockerfile.dev` is built from the same `base` target, never from the
  published image, so it does not depend on anything being published; it adds the browsers'
  libraries (the headless shell's set, plus the three the full Chromium adds), and bakes the same
  profile from this checkout's `packages/` as a `link:`. A deployment may mount a checkout over
  `/opt/dsh/packages`, but that checkout has to be **built**
  first (`pnpm build` turns `src/` into the `lib/` the manifests name): a linked
  package whose entry files are missing is put back to the image's copy, exactly like a broken one.
  `:dev` also installs the workspace's production dependency graph at `/opt/dsh` from the root
  lockfile, so a linked plugin's `dependencies` resolve there without installing dsh's own peers.
  A test or development convenience never goes into `Dockerfile`; the published image _should_ fail to
  launch a browser.
- **The image bakes the profile; the entrypoint keeps it to that.** A deployment with no profile gets
  the baked one, exactly as built — that is what keeps a restart free of downloads. An existing
  profile keeps the packages the image declares in the state it declares: a `link:` package the dev
  image baked (how `Dockerfile.dev` gives a deployment that mounts a **built** checkout over
  `/opt/dsh/packages` source to run) is always replaced with the image's link, whatever version the
  profile had, so the checkout is what runs. A copied package from the published image is compared
  by the version in its own `package.json`: one that is missing, declares without files, or sits
  below the image's version is put in place as files, `file:` specs are refreshed on every boot
  because their string cannot show that their files changed, and one at that version or above is
  left alone, which is where a pin or a fork lives. Nothing is ever removed, and turning a package off
  means dropping it from `dsh.profile.bundles`, never uninstalling it. Nothing names a package in the
  entrypoint.
- **Script in Node, not Python.** The images carry node 26 — which runs `.ts`/`.mts` directly, no
  flag needed — and no Python: whatever a check or a helper needs, it can do in Node.
- **Alpine is blocked, not abandoned.** `node-addon-require-builtin` ships `linux-*-gnu` prebuilds
  only, so a musl base dies at boot; revisit when upstream ships one, and keep musl-compatible
  choices in `entrypoint.sh` until then.
- **The state directory is runtime state**, bind-mounted and gitignored — not a place for the
  repository's scripts, and neither is the image. Local helpers live outside the repository, in a
  `tasks/` directory inside that state directory; verification helpers stay on the machine that
  runs them.
- **Runtime tools live under the state directory.** A tool installed at
  `~/.dsh/cache/<tool>/<version>/` gets a `current` symlink to the version in use, and
  `~/.dsh/bin` is on `PATH` for the unprivileged dsh process (set by `entrypoint.sh` after the
  privilege drop, never for root startup commands): link `~/.dsh/bin/<tool>` to
  `../cache/<tool>/current/bin/<tool>`, so replacing `current` takes effect on the next invocation
  without rebuilding the image. Keep the link generic — one name per tool — instead of teaching
  the image about a particular tool.
- **The broker socket is the only GitHub credential route.** With `GIT_BROKER_SOCKET` naming a
  mounted socket, `entrypoint.sh` runs `gcb setup` as the deployment user before dsh: git then asks
  the host's credential broker at push time, and nothing in this container holds a token. Without
  the mount the setup is skipped and the deployment behaves as before — no helper, no credentials,
  no surprise.
- **GitHub login stays through the broker.** `@idsh/remote-access` authenticates browsers by
  calling the host broker's `webAuth` operations (`webAuth.status`, `webAuth.begin`,
  `webAuth.callback`) over the host socket; the OAuth client secret and `allowedUsers` live only in
  the host config (`webAuth.github`), never in the dsh container. The callback URL is derived in the
  plugin from dsh's advertised public URL (`DSH_PUBLIC_URL` / `--public-url`, otherwise the listener
  origin, keeping any mount prefix) and passed to `webAuth.begin`; the broker validates it and uses
  it for the token exchange. `begin`/`callback` are offered
  only when login is configured; `?token=` and `dsh-auth-` cookies stay working as emergency access.
  Its inserted profile row must not reuse the id `remote-access`: dsh 0.4.0-rc.1's base bundle owns
  that id for `@deepseek-ai/dsh-api-remote-access`, which provides the `remoteAccess` service, and
  a duplicate id replaces that row and leaves the gateway and UI entries pending.
  The GitHub callback is handled from `webserver/request` before dsh's route admission: GitHub's
  cross-site top-level redirect is refused by dsh's `Sec-Fetch-Site` fence with a 403 before an
  anonymous WebRoute runs. A successful callback answers with a same-origin HTML page that
  navigates to the target, because a redirect would keep the first landing request cross-site.
  Changing the webAuth operations or config requires updating `ROADMAP.md`,
  `packages/host-broker/README.md` and `packages/remote-access/README.md` together.
- **The forge panel reads through the broker too.** `@idsh/forge-gcb` replaces the stock
  `forge-github` provider: its bundle patch must follow the official forge bundle layer in
  `dsh.profile.bundles`, and the image installs that bundle before the idsh packages. An existing
  profile that does not list the official forge bundle must add
  `@deepseek-ai/dsh-experimental-forge-bundle` before `@idsh/forge-gcb`; one that lists it after
  `@idsh/forge-gcb` must move it before. Restart afterwards (hot reload does not re-resolve bundles).
  Never install `gh` or a token in the container for it; reads use the typed `gcb gh` actions
  (`pr inspect`, `pr list`, `repo compare`, `repo file` and `auth status`). Provider selection lives
  in the persistent profile: rolling the image back does not remove `@idsh/forge-gcb` from
  `dsh.profile.bundles`; drop that entry and restart to restore the stock `forge-github` row.
- **Machine specifics never get committed.** The real compose file is gitignored; what is tracked
  is `docker-compose.example.yml` for the deployment, `docker-compose.broker.yml` for the broker,
  and the two channel overlays (`docker-compose.dev.yml` for the browser settings,
  `docker-compose.prod.yml` for the pinned images), which are a state-directory path, a
  public mirror and image names and hold nothing personal.
- **Each image has its own ignore file**: `.dockerignore` for `Dockerfile` (which copies
  `entrypoint.sh` and the tools the entrypoint runs, `tools/sync-companions.mts` and
  `tools/yaml-default.mts`),
  `Dockerfile.dev.dockerignore` for the dev image (`packages/`, `tools/dev/`, the root workspace
  manifests with `image/package.json`, plus the Dockerfile itself, which BuildKit reads from the
  context). Neither build carries the other's
  content, and a new `COPY` has to be whitelisted in the right one or the build fails loudly.
- **The `@deepseek-ai/dsh@…`/`pnpm@…`/`corepack@…` pins and the plugins baked into the images**
  are read by the custom managers in `renovate.json`: the first parses the `npm install -g` RUN
  line of either Dockerfile to its end, the second the `dsh plugin add` lines. Keep both readable
  by those regexes — on one line, and with the versions still in them.

## Images

| tag                   | contents                                                                 | used by                              |
| --------------------- | ------------------------------------------------------------------------ | ------------------------------------ |
| `devockr/idsh:base`   | dsh + pnpm, nothing baked, no browser libraries                          | the two images below                 |
| `devockr/idsh:latest` | `:base` + a profile baked from the registry (strict)                     | the deployment                       |
| `devockr/idsh:dev`    | `:base` + those libraries + Corepack; the profile baked from `packages/` | local runs and browser-driven checks |

Build the dev image with `pnpm dev`: it compiles the packages (`pnpm build`), then builds `:base`
and then `:dev` — in that order, and both orders are the point. `:base` carries
`entrypoint.sh` and `tools/sync-companions.mts`, so a `:dev` built without rebuilding it keeps the old ones, which is a stale image
that looks fresh; and the compiled `lib/` is what dsh loads, so `Dockerfile.dev` refuses to build a package
that has none — or whose `src/` is newer than its `lib/`, which is what a forgotten rebuild
looks like — rather than shipping one that cannot load, or is stale. `prepack` runs the same
build on publish. The dev overlay does not build anything: it selects
`image: devockr/idsh:dev`, refuses to pull, and resets the base service's `build`, so
`pnpm dev` stays the only path to `:dev`, and a stale `:base` cannot end up in a `:dev` that looks
freshly built. It needs Compose 2.24.4+ for `!reset`; an older one fails at parse time rather than
building the wrong image.
`docker compose build` is the published image on its own — the one build that needs the plugins
published.

`Dockerfile.dev` takes the broker's client from `code-vaults/gcb-client:dev` instead of npm; the npm
pin lives in the **published stage**, not `base`, so a gcb bump does not invalidate the dev base
layer. A gcb-only change needs only `docker build -f Dockerfile.dev -t devockr/idsh:dev .`; that
build needs `code-vaults/gcb-client:dev` (and `code-vaults/gcb-host:dev` for `deploy:dev`), built from
the broker checkout as `DEVELOPMENT.md` describes. The broker definition lives in
`docker-compose.broker.yml`; channel overlays pick only `dsh`'s image and `GCB_IMAGE` picks the
broker's. **Containerised is the recommended shape** — one lifecycle with the deployment. It
replaces a standalone broker rather than joining it: a host-supervised broker is still supported by
dropping the overlay and `dsh`'s `depends_on` entry, which also drops the overlay's IPv6 networks,
so that deployment keeps IPv4 or supplies its own.

- **The socket directory is host-only and dedicated.** `/opt/idsh-host/gcb-socket`
  unless `GCB_SOCKET_DIR` says otherwise; mounted read-only into `dsh`, read-write into `gcb`. Keep
  it outside the checkout and every dsh-writable mount, with every parent component host-controlled:
  owned by the gcb user or root, and not group- or world-writable unless it is a sticky directory
  that already contains the owned socket directory. The default lives under `/opt`, whose parent is
  normally root-controlled `755`; create `/opt/idsh-host` and the socket directory owned by the gcb
  user, mode `700`, instead of relaxing home-directory permissions. With the overlay the socket is
  `broker.sock` because the gcb sidecar binds `/run/git-broker/broker.sock`; a host-supervised broker
  may use another name when `GIT_BROKER_SOCKET` matches. When `--gcb-socket` is set, startup refuses
  extra entries, a non-socket entry with that name, a directory/parent owned by neither the gcb user
  nor root, group/world-writable directory or non-sticky parent permissions, or a missing component
  beneath a group/world-writable parent; it cannot inspect Compose's own bind mount. Source-root
  approval checks use the explicit host-side `--gcb-socket` and fail closed without it; main-root
  builds do not need gcb.
- **One socket directory, set consistently.** `GCB_SOCKET_DIR` and `GCB_DEPLOY_DIR` must name the
  directories the host broker uses (`gcb.socket`/`gcb.deployDir` or flags). Broker-driven Compose
  sets `GCB_SOCKET_DIR`; a manual Compose command must export it in its shell, even for the default,
  and exported variables override `.env`/`COMPOSE_ENV_FILES`. Keep targets in `.env` or the active
  env file, or export them before every later command; no stale values. Host config lives in
  `idsh-host --config <file>` (YAML, see `packages/host-broker/README.md`); `host.layout` previews
  and `host.layout.apply` edits `gcb.socket` comment-preserving and creates the directory `0700`,
  keeping the effective socket filename. Explicit flags override the file; restart the broker
  without an overriding flag, then recreate `dsh` and `gcb` together. Moving the socket is a full
  migration: confirm both `/run/git-broker` bind sources in `docker compose config` with the
  recreate's `-f` files and environment, recreate the full project (dev `deploy.recreate` with
  `GCB_IMAGE`; production full `docker-compose.prod.yml`), never `gcb.update` or a service-filtered
  recreate. A failed full recreate reports split socket directories; rerun or restore the old
  topology, since image rollback does not move the socket directory.
- **Approval policy.** The deployment's gcb configuration must deny `pr:review` approve for the
  repository (nested YAML `actions` → `pr:review` → `denyApprove`, top-level or under
  `hosts.<host>`) on both the socket daemon and `gcb host`; both must run a gcb build that supports
  the field, or an agent inside dsh can submit the approval through a gcb person route.

A cached layer once left a browser-dependency set inside `:latest` that the Dockerfile no longer
declared. After an apt change, check the image instead of trusting the build; `--no-cache` when in
doubt.

## Deploying

Rebuilding the container kills whatever is running inside it — including an agent session (sessions
live in the state directory, so the conversation survives, the process does not).

A change in `Dockerfile`'s **base** stage, `entrypoint.sh`, or `tools/sync-companions.mts` needs
that base rebuilt: after merge, `deploy.build` with `target: base`, then a `dev` build, then the
recreate. An unmerged dev build can instead choose the source root, which builds a temporary base
from the PR and then `:dev` without moving `:base`; `pnpm dev` builds both images from the checkout
for local work and starts nothing — run the resulting `:dev` (or a recreate) to exercise the
entrypoint. A recreate from locally built images is a manual deployment: it is outside
`deploy.rollback`'s record, which still names the broker's last build.
A change in `Dockerfile`'s **published** stages (the profile install, including `gcb-client`) is not
in `:dev` at all; it ships through the published-image workflow.
`deploy.build` takes the root surface from `main` by default; when a PR or branch changes any of
those files, `deploy.source` reports them and the confirmation asks the person to choose main's
root or the source's for a dev build, bound to the preview identity. Choosing the source root
builds a temporary base from the source's `Dockerfile`, then `:dev` from that base; the shared
`:base` tag and the rest of the deployment are untouched. The source may change `Dockerfile.dev`
as well as `Dockerfile`, `entrypoint.sh` or other `tools/`; the confirmation names the root risk
because those files run as root when the image starts. A source-root dev build also requires an
approving review from a repository owner, member or collaborator on the PR's current head; the
broker checks that through the explicit host-side gcb socket (`--gcb-socket`), kept outside the
deployment checkout and every dsh-writable mount (the startup check cannot inspect bind mounts),
using each reviewer's latest review and the checkout's `origin`. The
temporary base is labelled so a cleanup failure is retired by the next image sweep, and the build
result reports cleanup failures. Selecting the source root always rebuilds the temporary base,
replacing the previous dev-root-only path without a base rebuild. The preview carries
`sourceRootIncludesBase` and the plugin must
send the internal `rootIncludesBase: true` acknowledgement for a source-root build, so an older
plugin's "base image is not rebuilt" confirmation cannot silently trigger a base rebuild; an older
broker without the field keeps the legacy dev-root flow. Base, published and `deploy.main` builds
stay main-only. Merge the root change before production.

- **The broker and the plugin are two lifecycles.** The plugin ships in the image; the broker runs
  from the deployment's checkout on the host. The plugin reads `ops.describe` at load and again every
  minute, so a broker change reaches it without a recreate, and a plugin change never reaches the
  broker.
  The answer is negotiated — a client declaring its `protocol` gets `{protocol, version, ops}`, a
  client declaring nothing gets the bare table — so updating one side alone cannot cost the other its
  tools. The plugin warns in two shapes, and they mean different things: a **bare table** means the
  broker is older — update it with `broker.update`, and the next refresh picks up the table; two
  **different numbers** mean one side is ahead of the other, and the lower number is the older side —
  update that one (`broker.update` for the broker, a rebuild of the image and a recreate for the
  plugin). Neither shape means "the broker is broken".
- Start it **on the host, detached** (`setsid sh -c '…' >/dev/null 2>&1 < /dev/null &`): a restart
  dies with the connection that asked for it. The command itself, with the host and the paths,
  lives in the local deployment notes. A deployment may wrap it in a local script that warms the
  image layers and logs what it did — read the log, don't assume.
- Until the plugins are published the published image cannot be built at all, so local runs use
  `:dev` (built from `:base`, plugins from `packages/`) — which is also what "dogfood the source"
  means here. `pnpm deploy:prod` drives `docker-compose.prod.yml`: it pulls the pinned
  `IDSH_IMAGE`/`GCB_IMAGE` and recreates the deployment, verifying the image and health — it
  never builds, because the published stage installs its plugins strictly and a locally built
  image is not the release. `--dry` stops after resolving the config. The production file never
  names `:latest`.
- **A deployment must declare a health check.** After `compose up -d` the broker watches the
  container it created: success is compose exiting zero, that container `running` with
  `health=healthy`, and — when the operation knows it — running the image it was supposed to (the
  built `:dev`, the current `:dev`, or a rollback's target). A non-zero compose fails the recreate
  even when a container looks fine, and a
  container with no health status at all counts as failed, because a boot line proves nothing. On
  failure it restores the image it found (the recorded one when nothing was running; `deploy.main`
  uses the image recorded before its build), except when a failed compose left the container
  unchanged and healthy — then nothing is restored, since a rescue would only reproduce it.
  `docker-compose.example.yml` carries the working probe, including its three traps: the address
  must be the one dsh bound (never `127.0.0.1`), `--noproxy` is required because the proxy
  variables are in the container's environment, and the HTTP status is checked explicitly — 200/401/3xx
  are answers, a 5xx is not.

- A restart is enough when only the _profile_ changed: it re-runs the entrypoint and re-resolves
  bundles. **Hot reload does not re-resolve bundles.**
- **Compose runs as the user who owns the deployment.** `~`-relative bind sources and
  `${UID}`/`${GID}` resolve against whoever invokes it, so the same file launched from another
  HOME (a root container, say) binds different paths — and `docker compose up -d` removes the
  old container _before_ creating the new one, which makes that an outage rather than an error.
  Pass the real HOME, create a throwaway container with the deployment's own bind list before
  recreating, and prove the rollback in that same environment. The concrete commands live in
  the local notes.
- A detached command needs `docker` on `PATH` (or an absolute path) and stderr not discarded: a
  missing binary looks exactly like a successful restart.
- `docker run <image> <cmd>` may hand `<cmd>` to the entrypoint as arguments. Use `--entrypoint`,
  `--user <uid>:<gid>`, absolute paths, and the flags that borrow a running container's
  volumes/network when a check has to reach the live server.

## Verifying

Observe the running thing; do not reason from source.

- Client plugins write markers into `document.body.dataset` (`idshPrivileged`, `idshMobile`).
- **A loopback origin is privileged by definition** — to show that a plugin flipped the gate, load
  the page over a non-loopback address.
- Take the **newest** boot token (an older one answers 401). Logs accumulate across restarts: use
  timestamps before reading anything into a count.
- Browser-driven checks run in `:dev`, not in the published image. The browser binaries are in
  neither image: they live under the state directory (`PLAYWRIGHT_BROWSERS_PATH`), which is why
  a container rebuild re-uses them, and `PLAYWRIGHT_DOWNLOAD_HOST` points a real download at a
  mirror on a slow network — `docker-compose.dev.yml` sets both, the second to the same public
  npmmirror `NPM_REGISTRY` defaults to. An install that was killed leaves a `__dirlock`
  behind and the next attempt waits on it — clear that before retrying.
- For A/B work that must not touch a live deployment, boot a throwaway state directory with its
  own profile instead of the deployment's, and point the launcher at a different dsh build when
  you need one.
- `dsh --profile <name> --dump-config` prints `# == <bundle>, patched by <package>` — that is how
  to prove which layer supplies a value.

## Packages under `packages/`

- Layout: `src/index.ts` for the host half and, when there is a browser half, `src/client.ts`
  — a plain script with no imports, because dsh serves exactly one file per package —
  compiled by `tsc` into `lib/`, which is what `main`/`exports`/`files` name and what ships;
  `cordis.patch.yml`, `README.md`; npm scope `@idsh`.
- **A host program is the exception**: `packages/host-broker` has no `dsh` field and no client
  half. Its `bin` is the program, its entry is `lib/index.js` like the others, and it is published
  like the rest but never baked into the profile — the image's plugin set is the packages that
  declare `dsh`.
- **`lib/` is build output**, gitignored, produced by `pnpm build` — `tsc -b tsconfig.build.json`,
  one project graph over the five packages that share `tsconfig.base.json` — _before_ the images
  are built — `Dockerfile.dev` ships those compiled files and refuses to build a package whose
  `lib/index.js` — or `lib/client.js`, when the package also has a browser half — is missing, or
  whose `src/` is newer than the `*.tsbuildinfo` of its build (the state `tsc -b` itself compares
  against; a single output would false-positive on an incremental rebuild), so a forgotten rebuild
  fails the build instead of shipping a `link:` target with nothing to load. `tsc -b` trusts
  its own `*.tsbuildinfo`, so a removed `lib/` — or a removed `lib/*.d.ts` — has to take that
  state with it (`tsc -b --clean tsconfig.build.json`, or `--force`); `pnpm build` alone answers
  "up to date" and leaves the files absent.
- **A package has no URL.** Its browser half arrives through the bundle endpoint
  (`plugins/??<pkg>/client.js,…&rev=…`), and nothing else under the package is reachable — on a
  deployment the app's own `/favicon.svg` answers 200 while every `/plugins/…` path answers 404.
  What dsh does expose is the manifest `icon` field: a path relative to the package, SVG/PNG/JPEG/
  WebP up to 256KiB, read by the host without activating the plugin and handed to the web UI as a
  `data:` URI. A file the page itself needs therefore has to travel inside the browser half.
- **Synthetic keyboard events have no default behaviour.** A plugin that wants an editor command
  has to drive it: the composer is Lexical, and its `insertLineBreak` runs from `beforeinput` — a
  dispatched `Shift+Enter` inserts nothing, however it is routed.

- A patch **replaces the row's whole `config`** — restate every key that should survive.
- Patch YAML takes `#` comments only; `//` fails validation and the install rolls back.
- `link:` dogfoods from source; `file:` copies.
- An image's plugin set is the `dsh plugin add` line its Dockerfile bakes with: registry versions in
  `Dockerfile`, `link:` copies from `packages/` in `Dockerfile.dev`. `pnpm run version` writes the
  `Dockerfile` versions from the manifests, and the second custom manager in `renovate.json` still
  tracks those lines, for a version published outside this flow.
- **A plugin's runtime dependencies belong in `dependencies`; `@deepseek-ai/dsh-*` stay
  `peerDependencies`.** The published image installs a plugin's own packages from the registry, and
  `:dev` installs the workspace's production graph at `/opt/dsh` from the root
  `package.json`/`pnpm-workspace.yaml`/`pnpm-lock.yaml`: it derives a no-peer lockfile first, then
  installs `--prod --frozen-lockfile --ignore-scripts` with `auto-install-peers=false` and
  `shamefully-hoist=true`, and both passes use `--ignore-pnpmfile` so a repository pnpmfile hook
  cannot run as root during the build even with `--ignore-scripts`. Excluding the `@deepseek-ai/*`
  peers keeps the dsh the base image pins as the only copy and avoids shadowing it; hoisting lets a
  linked plugin — or a built checkout mounted over `/opt/dsh/packages` with no `node_modules` of its
  own — resolve its dependencies through `/opt/dsh/node_modules`. A `devDependency` pin instead
  fights the version the container actually runs. The host program (`packages/host-broker`) is the
  exception: its own runtime dependencies, such as the YAML parser for its host config, are
  installed with the host CLI and never enter the dsh profile.
- **The `@deepseek-ai/*` peer ranges carry one clause per dsh line, and a new line needs its own.**
  Only untagged and rc releases are supported: never add an alpha clause; a line whose first
  compatible release is alpha is declared by its untagged range (`^0.2.3`), and a line with rc
  releases starts at its rc (`^0.3.0-rc.1`). npm lets a prerelease satisfy a range only when a
  comparator has a prerelease on the same `major.minor.patch`, so no static range covers a line
  whose patch position is still open: `>=0.2.0-rc.1 <0.3.0` accepts `0.2.0-rc.2` but not
  `0.2.1-rc.1`, `0.2.x-0` accepts neither, and `*` accepts nothing in default mode. When dsh
  publishes a new line, add its clause (`^0.2.2-rc.1` and so on) to every plugin package that
  declares that peer, and check it with dsh's own semver: the version the images pin must satisfy
  the range, or the deployment cannot install its own plugins. `tools/check-peer-ranges.mts`, run
  in `ci.yml`, rejects non-rc prerelease clauses and checks every `@deepseek-ai/dsh-*` range
  against the pinned dsh.
- New workspace package → `pnpm install --force`, and drop `node_modules/.pnpm/lock.yaml` plus
  `.pnpm-workspace-state-v1.json` if the importer is skipped.

## Scripts under `tools/`

- **`tools/` itself holds what ships or what CI runs**: the release and check scripts
  (`sync-image-pins.mts`, `check-image-changesets.mts`, `check-peer-ranges.mts`), the shared
  `image-pins.mts` and `types.d.ts`, and
  `sync-companions.mts` and `yaml-default.mts` — the scripts `entrypoint.sh` runs at boot, which
  the `Dockerfile` copies by name so that everything else here stays out of the image.
- **`tools/dev/` is for local development only** — `deploy-dev.ts`, `deploy-prod.ts`,
  `ui-probe.mts` — nothing in there runs in CI or ships. A directory of
  its own, rather than a per-file convention, because the rule is who runs it, and that is a
  property of the whole set.

## Docs site

- `pnpm docs:dev` / `pnpm docs:build` render `README.md`, `DEVELOPMENT.md`, `ROADMAP.md` and each
  package's `CHANGELOG.md` as a small site (`docs/`, `index.html`, `vite.config.ts`). It has no
  content of its own: the Markdown files are the source, and `dist/` is build output and
  gitignored. `@vitejs/plugin-react` is used rather than the SWC one because `@swc/core` needs a
  build script, which `allowBuilds` refuses.

## Releasing and CI

- **Every action is pinned to a full commit SHA with its release tag in a trailing comment**
  (`uses: actions/checkout@<sha> # v7.0.1`): a tag can be moved, a SHA cannot.
- A change to a package's behavior or published code under `packages/` needs a changeset
  (`.changeset/`). A documentation-only update (for example a package README) does not need one. The
  `Release` workflow folds changesets into one version PR and publishes it with `pnpm release` —
  `changeset publish`, which runs each package's `prepack`, so the tarball it uploads always carries
  a fresh `lib/`.
- **pnpm is pinned once, in `packageManager`**, which `pnpm/action-setup` reads — no `version:`
  in a workflow. `Dockerfile`'s `npm install -g pnpm@…` carries the same number and Renovate keeps
  both current; the dev image's Corepack pin rides the same manager. It also gives
  `pnpm-lock.yaml` a second document (the `pnpm` package and its `@pnpm/exe` set): that is
  pnpm 12 recording the managed version, not damage.
- `autofix.yml` fixes formatting and autofixable lint on pull requests, and has to keep the name
  `autofix.ci`; `pkg-pr-new.yml` runs `pkg-pr-new` through `pnpm dlx`, against that project's advice
  to use the lockfile in CI, to keep a preview-only tool out of the workspace dependencies.
- **`pnpm lint` is the whole lint gate**: oxlint, eslint and tsc in parallel
  (`concurrently 'pnpm:lint:*'`, the three legs `lint:ox`, `lint:es`, `lint:tsc`). There is no
  separate typecheck script and CI calls only `pnpm lint`, so a new `lint:…` script joins the gate
  by being named that way. `pnpm fix` runs the two fixers.
- **Only `ci.yml` pins Node lines**: a matrix of 24 (the oldest line `engines`
  allows) and 26 (what the images run). Every other workflow runs `lts/*`, because none of
  them decides what ships.
- **The `Dockerfile` pins ride changesets' version lifecycle**: `pnpm run version` runs
  `tools/sync-image-pins.mts`, so the version pull request bumps the `dsh plugin …` lines with the
  manifests — never by hand. It has to be `pnpm run version`: bare `pnpm version` is pnpm's own bump
  and dies asking for a version argument. The script only moves the version and keeps each line's
  shape, because `renovate.json`'s second custom manager still reads those lines.
- **The image has a version of its own, in `image/`**: a private package that carries nothing else, so
  changesets bumps it and never publishes it (`privatePackages.version`; npm never sees it). A release
  that changes what the image bakes has to bump it in **one** of its changesets — changesets applies
  the whole set at once, so one bump covers the release; `tools/check-image-changesets.mts` (run by
  `ci.yml`) enforces the same rule on the only set it can see, one pull request, which is stricter
  than the release. That version is the only thing that releases the image, and `release.yml` decides
  by asking the registry: one step reads `image/package.json` and looks the tag up through Docker
  Hub's tag API — 200 published, 404 not, anything else fails the step — once the changesets action
  reports `has-changesets == 'false'`. A diff against `github.event.before` cannot answer that: the
  same commit may be re-run, and a failed attempt leaves the version unchanged, which is how `0.0.3`
  was skipped once. A private package publishes nothing, so the action's own `published` flag
  cannot be the image's trigger.
- **Type coverage is its own CI step, after the build**: `pnpm typecov` runs
  `tools/typecov.mts`, which measures every project (the root one, `docs/` and each package's,
  since `type-coverage` handles one tsconfig per run) and refuses to run before `pnpm build` — a package
  types through its own `lib/*.d.ts`, so an unbuilt tree measures something else.
- **The image job publishes `Dockerfile`'s final stage** — not `:base`, which is a stage — to
  `ghcr.io/devockr/idsh` and `docker.io/devockr/idsh` as `:latest`, `:sha-<commit>` and `:<version>`.
  It is a multi-arch manifest list for `linux/amd64` and `linux/arm64`: the base pin is a manifest-list
  digest, which is what lets one `FROM` resolve per platform, and the arm64 half runs under QEMU on an
  amd64 runner — the slow half, which is what the job's `timeout-minutes` is for.
  `node-addon-require-builtin` ships `linux-arm64-gnu` prebuilds, so dsh installs there.
- **The release build installs from the official registry**, not the mirror the Dockerfiles default to
  for local builds: `release.yml` passes `NPM_REGISTRY=https://registry.npmjs.org/` as a build
  argument. A mirror is for a slow network, not for the thing that publishes.
- **The `unknown/unknown` rows on the package page are the attestations**, not a broken build:
  `buildx` writes provenance and the SBOM into the same manifest list as entries that carry no real
  platform. `release.yml` keeps both on (`provenance: true`, `sbom: true`) — they record which
  commit and workflow produced a digest, though nothing here signs them. Do not turn them off to tidy
  the page.
- **The Hub page is maintained by hand, on purpose.** Docker Hub's Overview changes only through its
  REST API, and that API grants repository metadata writes to tokens carrying Read, Write _and_
  Delete — measured: Read and Write alone answer 403 `insufficient scope`, and "Allow Cloud
  Sandboxes access" makes no difference. Those permissions are account-wide and a token that can
  delete repositories has no business in CI, so nothing here automates the page: it is a short,
  Hub-specific text pasted into the settings page, not `README.md`. The OCI labels keep the sidebar
  correct without any credential.
- **Docker Hub needs `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN`** (an access token, not the account
  password); both registry logins run before the build, so a missing one fails the job rather than
  leaving one registry a release behind the other. A change that moves neither a package nor the image
  — a Renovate pin bump, an `entrypoint.sh` fix with no changeset — reaches the published image with
  the next release.

## Pull requests

- Target `main`; a stacked PR uses the branch below as its base, and GitHub retargets it on merge.
- Fetch before pushing; never force-push a branch you did not author.

## The plan

`ROADMAP.md` is the design and plan; `packages/host-broker/README.md` documents the operation table.
A change that implements or alters an operation updates `ROADMAP.md`, `README.md` and this file in
the same pull request — the next session reads the repository, not private notes.
