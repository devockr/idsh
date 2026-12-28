# idsh

[![GitHub Actions](https://github.com/devockr/idsh/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/devockr/idsh/actions/workflows/ci.yml?query=branch%3Amain)
[![GitHub release](https://img.shields.io/github/release/devockr/idsh)](https://github.com/devockr/idsh/releases)
[![Docker image version](https://img.shields.io/docker/v/devockr/idsh?sort=semver)](https://hub.docker.com/r/devockr/idsh/tags)
[![Docker image size](https://img.shields.io/docker/image-size/devockr/idsh)](https://hub.docker.com/r/devockr/idsh)
[![Docker pulls](https://img.shields.io/docker/pulls/devockr/idsh)](https://hub.docker.com/r/devockr/idsh)
[![GHCR](https://img.shields.io/badge/ghcr.io-devockr%2Fidsh-blue?logo=github)](https://github.com/devockr/idsh/pkgs/container/idsh)

[![Conventional Commits](https://img.shields.io/badge/conventional%20commits-1.0.0-yellow.svg)](https://conventionalcommits.org)
[![Renovate enabled](https://img.shields.io/badge/renovate-enabled-brightgreen.svg)](https://renovatebot.com)
[![Code Style: Oxfmt](https://img.shields.io/badge/code_style-oxfmt-black.svg)](https://github.com/oxc-project/oxc)
[![type-coverage](https://img.shields.io/badge/dynamic/json.svg?label=type-coverage&prefix=%E2%89%A5&suffix=%&query=$.typeCoverage.atLeast&uri=https%3A%2F%2Fraw.githubusercontent.com%2Fdevockr%2Fidsh%2Fmain%2Fpackage.json)](https://github.com/plantain-00/type-coverage)
[![changesets](https://img.shields.io/badge/maintained%20with-changesets-176de3.svg)](https://github.com/changesets/changesets)

> Dockerized [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) web UI.

## Packages

| Package                                          | Description                                                                                             | Version                                                                                                           |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| [`@idsh/mobile`](/packages/mobile)               | Touch CSS, Enter as a line break, and the home-screen icon                                              | [![npm](https://img.shields.io/npm/v/@idsh/mobile.svg)](https://www.npmjs.com/package/@idsh/mobile)               |
| [`@idsh/privileged-ui`](/packages/privileged-ui) | The settings page and DeepSeek account sign-in over a non-loopback origin                               | [![npm](https://img.shields.io/npm/v/@idsh/privileged-ui.svg)](https://www.npmjs.com/package/@idsh/privileged-ui) |
| [`@idsh/remote-access`](/packages/remote-access) | Remote access: binds an address, keeps the mux alive, and optionally gates browsers behind GitHub login | [![npm](https://img.shields.io/npm/v/@idsh/remote-access.svg)](https://www.npmjs.com/package/@idsh/remote-access) |
| [`@idsh/host-broker`](/packages/host-broker)     | The host side of `@idsh/host-ops`: a typed, audited socket (not a dsh plugin)                           | [![npm](https://img.shields.io/npm/v/@idsh/host-broker.svg)](https://www.npmjs.com/package/@idsh/host-broker)     |
| [`@idsh/host-ops`](/packages/host-ops)           | The dsh tools that ask the host broker over a unix socket                                               | [![npm](https://img.shields.io/npm/v/@idsh/host-ops.svg)](https://www.npmjs.com/package/@idsh/host-ops)           |
| [`@idsh/forge-gcb`](/packages/forge-gcb)         | The dsh GitHub forge provider backed by gcb, without gh in the container                                | [![npm](https://img.shields.io/npm/v/@idsh/forge-gcb.svg)](https://www.npmjs.com/package/@idsh/forge-gcb)         |

## Documentation

- [`DEVELOPMENT.md`](./DEVELOPMENT.md) — building, testing, the local dev channel, the UI probe, the
  docs site and releasing.
- [`ROADMAP.md`](./ROADMAP.md) — the design and plan for reaching hosts, the LAN and the router.
- Each package's `README.md` documents using it; [`AGENTS.md`](./AGENTS.md) records the repository's
  invariants for contributors and agents.

## Requirements

- Docker with BuildKit and Docker Compose **2.24.4+** (the channel overlays use `!reset`).
- Node.js **≥24** and pnpm **12.30.1** are only needed for source builds, tests and the helper
  scripts in `package.json`; see [`DEVELOPMENT.md`](./DEVELOPMENT.md).

## Getting started

These steps deploy the published images with the production channel (`docker-compose.prod.yml`).
For building and running from source, see [`DEVELOPMENT.md`](./DEVELOPMENT.md).

1. Choose and export the two host directories, then prepare them as the user who will run the
   broker. Shell expansion does not read `.env`, and these values must match `.env` and the host
   broker:

   ```sh
   export GCB_DEPLOY_DIR="${GCB_DEPLOY_DIR:-$HOME/.broker-host}"
   export GCB_SOCKET_DIR="${GCB_SOCKET_DIR:-/opt/idsh-host/gcb-socket}"

   install -d -m 700 ~/.local/state/idsh-host
   # already root-owned from an earlier rootful 'compose up'?
   sudo chown -R "$(id -u):$(id -g)" ~/.local/state/idsh-host
   chmod 700 ~/.local/state/idsh-host

   # The default socket directory lives under /opt, which is normally root-owned: create its
   # host-controlled parent once, owned by you, mode 700.
   sudo install -d -m 700 -o "$(id -u)" -g "$(id -g)" /opt/idsh-host
   mkdir -p .dsh "$GCB_DEPLOY_DIR/log" "$GCB_DEPLOY_DIR/user.refresh.lock"
   install -d -m 700 "$GCB_SOCKET_DIR"
   ```

   Compose creates a missing bind source as root, and the broker then cannot write its socket, audit
   log or a build log there. Keep `$GCB_SOCKET_DIR` dedicated to the socket, owned and writable
   only by the user gcb runs as, outside the checkout and every dsh-writable mount; every parent
   path component must be host-controlled. The detailed socket rules and host-broker setup are in
   the [host-broker README](packages/host-broker).

2. Copy the compose template and configure `.env`:

   ```sh
   cp docker-compose.example.yml docker-compose.yml
   ```

   `.env` is gitignored, so it is safe to keep the deployment's values there:

   ```dotenv
   UID=1000
   GID=1000
   IDSH_IMAGE=ghcr.io/devockr/idsh:<version-or-sha>
   GCB_IMAGE=ghcr.io/code-vaults/gcb-host:<version-or-sha>
   GCB_SOCKET_DIR=/opt/idsh-host/gcb-socket
   # GCB_DEPLOY_DIR=/home/you/.broker-host  # only when not using the default
   ```

   `UID` and `GID` are the host user's ids (Compose forwards them to `PUID`/`PGID`). Pin both images
   to immutable tags as the release publishes; production never uses `:latest`. Use the same
   `GCB_SOCKET_DIR` and `GCB_DEPLOY_DIR` values exported in step 1 and configured in the host
   broker. Exported variables take precedence over `.env` and `COMPOSE_ENV_FILES`: keep the
   targets consistent and do not leave stale values.

3. Initialize the credential broker and authorize it once:

   ```sh
   gcb init --mode sidecar --dir "$GCB_DEPLOY_DIR" ...
   gcb authorize
   ```

   The broker's own README documents `init`, `authorize` and the public-read flow. After
   `gcb authorize`, add the `user.refresh` and `user.refresh.lock` mounts from the header of
   `docker-compose.broker.yml` to the `gcb` service in your gitignored `docker-compose.yml`. For
   public reads, create `$GCB_DEPLOY_DIR/public.refresh` and
   `$GCB_DEPLOY_DIR/public.refresh.lock` and add their mounts from the same header. The generated
   config, key and token stay in `$GCB_DEPLOY_DIR` and are mounted by `docker-compose.broker.yml`.

4. Check the rendered bind sources, then start the deployment:

   ```sh
   docker compose -f docker-compose.yml -f docker-compose.broker.yml \
     -f docker-compose.prod.yml config
   # Confirm both /run/git-broker bind sources resolve to "$GCB_SOCKET_DIR" and the
   # user.refresh/public.refresh bind sources resolve to "$GCB_DEPLOY_DIR".
   docker compose -f docker-compose.yml -f docker-compose.broker.yml \
     -f docker-compose.prod.yml up -d --no-build
   ```

   The `config` output shows the effective bind sources and environment; check it before
   recreating, especially after changing a directory. With Node.js and pnpm installed,
   `pnpm deploy:prod` performs the pull, recreate and verification for you; see
   [`DEVELOPMENT.md`](./DEVELOPMENT.md).

   A host-supervised broker is supported instead of the containerized one: drop
   `docker-compose.broker.yml` (and with it `dsh`'s `depends_on` entry and IPv6 network settings),
   mount the host-only socket directory read-only into `dsh` at `/run/git-broker`, and set
   `GIT_BROKER_SOCKET=/run/git-broker/broker.sock`. See the broker README and the header of
   `docker-compose.broker.yml`.

5. Read the one-time token from the logs and open the UI:

   ```sh
   docker compose logs dsh
   # dsh web: http://<the address it bound>:3080/?token=...
   # take the token from that line; the address in it is the one inside the container,
   # so open it through the published port below (`--public-url` replaces the address when set)
   ```

   Open `http://127.0.0.1:15080/?token=<token>` on the Docker host. The template publishes the port
   on loopback only; widen it or put a reverse proxy in front as described under
   [Ports and volumes](#ports-and-volumes) and [Notes](#notes).

The entrypoint decides what the server binds: it hands dsh this container's own address, which is
the address a published port forwards to — a listener on `127.0.0.1` _inside_ the container cannot
receive such a connection. An explicit `--host` wins and `DSH_BIND_HOST` overrides the choice; set
`DSH_BIND_HOST=127.0.0.1` to keep the server on loopback, where a published port cannot reach it and
you go through the container's own network namespace instead (`docker exec`, or
`docker run --network container:dsh`). Binding one address means every LAN address reaches the UI
once the port is published; read [`@idsh/remote-access`](packages/remote-access/)'s security notes
before exposing it.

The image also bakes that package into a fresh profile, where its live job is the UI's multiplexed
WebSocket: it raises the heartbeat interval so the connection survives a stall. It can additionally
require a GitHub login: configure `webAuth.github` (OAuth client id/secret and the `allowedUsers`
list such as `[JounQin]`) in the host broker's config; the broker keeps the secret and the
allowlist, `@idsh/remote-access` derives the callback URL from `DSH_PUBLIC_URL` (or the listener
origin) and verifies the browser through it. See the
[host-broker](packages/host-broker/) and [remote-access](packages/remote-access/) READMEs. Its `0.0.0.0`
fallback for the bind is unreachable, because the entrypoint already defines the address and
0.2.1-alpha.2 and later refuse the wildcard wherever it comes from. Disabling the package — the
UI's Plugins page, or dropping it from `dsh.profile.bundles` — therefore no longer returns the
server to loopback; `DSH_BIND_HOST` is what does that. Nothing is uninstalled either way, since a
package the image declares is put back on the next start.

The DeepSeek API key is **not** an environment variable: add it in the web UI's settings once the
container is up. It is kept in the state directory, so it survives a rebuild and never reaches the
image or the process environment. The UI token rotates on every restart.

## Configuration

Environment variables (see `docker-compose.example.yml`):

| Variable                                                | Purpose                                                                                                                                                                                                    | Default                           |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `PUID` / `PGID`                                         | uid/gid dsh runs as (and owns bind-mounted files as); compose forwards the host's `$UID`/`$GID`                                                                                                            | `$UID` / `$GID`                   |
| `NPM_REGISTRY`                                          | npm/pnpm/yarn registry: the image build and the user-level configs use it (the release build on GitHub Actions passes the official one)                                                                    | `https://registry.npmmirror.com/` |
| `DSH_TRUSTED_HOSTS`                                     | Space-separated host authorities allowed by dsh's browser-trust fence                                                                                                                                      | —                                 |
| `DSH_PUBLIC_URL`                                        | Public HTTP(S) root to advertise behind a prefix-stripping proxy; pair it with `DSH_TRUSTED_HOSTS`                                                                                                         | —                                 |
| `DSH_BIND_HOST`                                         | Concrete address dsh binds, defaulting to the container's own (the wildcard is refused): set it to `127.0.0.1` to give up remote reach, or to one address when several networks make the default ambiguous | this container                    |
| `DSH_IPV6_SUBNET`                                       | ULA subnet for the compose network's IPv6 half; override it when it collides with a network or route on the host, or drop the whole `networks` block to stay IPv4-only                                     | `fd00:d5c0:0:1::/64`              |
| `http_proxy` / `https_proxy` / `all_proxy` / `no_proxy` | Outbound proxy for dsh's HTTP requests                                                                                                                                                                     | —                                 |
| `GIT_BROKER_SOCKET`                                     | Path of the host credential broker's socket inside the container; when it is a mounted socket, git asks the broker at push time instead of holding a token here                                            | —                                 |
| `GIT_BROKER_REQUIRE`                                    | `1` makes the helper fail closed instead of falling back to another credential helper                                                                                                                      | —                                 |

Deployment and Compose variables: `IDSH_IMAGE` and `GCB_IMAGE` choose the channel images, and
`GCB_DEPLOY_DIR` and `GCB_SOCKET_DIR` name the broker's host directories. See
[Getting started](#getting-started) and the [host-broker README](packages/host-broker).

At boot the registry is written into `~/.npmrc`, `~/.yarnrc` and `~/.yarnrc.yml` (corepack
and node-gyp mirrors follow), not into the environment — so a project that pins its own
registry still wins. `NPM_CONFIG_REGISTRY` and `YARN_NPM_REGISTRY_SERVER` are therefore
**not read**; drop them from old compose files. Variables with no default are passed through
by name, so an unset one stays unset rather than becoming empty.

## Ports and volumes

- `127.0.0.1:15080:3080` — host port `15080` → dsh's internal web server (`3080`), bound to
  loopback so only a reverse proxy on the host reaches it. Widen it to `15080:3080` to publish the
  port itself; then whatever authority that port is reached on has to be trusted by the fence.
- `./.dsh` → `/home/app/.dsh` — dsh state, credentials and package-manager caches
  (persist). This is the template's only mount.
- Add the rest yourself, for example `./workspace:/home/app/Workspaces` for a
  workspace or `./ssh:/home/app/.ssh` for an ssh config. The template deliberately
  prescribes none.
- `${GCB_SOCKET_DIR:-/opt/idsh-host/gcb-socket}:/run/git-broker:ro` — optional: the
  host credential broker's host-only socket directory, mounted read-only. It is the one mount that
  replaces a GitHub token in this container — see
  [GitHub without a token in the container](#github-without-a-token-in-the-container) for why, and
  for the two variables that go with it. `docker-compose.broker.yml` adds this mount for the
  containerized broker and mounts the same directory read-write in `gcb`.

## GitHub without a token in the container

### The problem

The agent works inside this container and pushes commits. That needs a GitHub credential, and every
obvious way to provide it puts a **standing secret where the agent can read it**: a personal access
token in an environment variable or a file under the state directory, an ssh key mounted for it, or
credentials baked into a derived image. A long-lived token there is readable by anything the agent
runs, survives after the session that needed it, has to be rotated by hand, and travels with every
copy of the state directory. "The agent should not be able to do that" is not a control when the
agent is the thing holding the token.

### The design

[git-credential-broker](https://github.com/code-vaults/git-credential-broker) moves the secret out
of the container:

- the broker runs **on the host**, holds the GitHub App's private key and the allowlist, and talks to
  GitHub itself;
- the container mounts **only a unix socket** — a path, not a secret;
- `gcb setup` (from `entrypoint.sh`, as the deployment user) records git's credential helper, and
  git asks the socket **at push time**;
- the broker mints a short-lived installation token for that one push, records the request in its
  audit log, and hands it over; nothing is written to the container's filesystem.

So the container holds no GitHub credential at rest, and a host-side allowlist change controls
**future** issuance rather than sweeping every token already in flight — one that was minted stays
usable at GitHub until it expires, about an hour, which is the broker's own documented window. The
App's permissions say what a push may touch. `gcb setup` writes the deployment user's `~/.gitconfig`
and the helper's own socket/CA files — configuration, never a credential. The image ships the
client, not a wrapper for every other tool: what an agent uses is `gcb pr`, `gcb gh`, `gcb logs` and
`gcb run`, which talk to the same socket, so the API calls it chooses to make do not need a second
credential either.

### What it does not do

- It is **not a sandbox**: a repository the allowlist admits is one the agent can push to, and the
  App's permissions bound what a push can change. That is the intended boundary, not a gap.
- It does **not** keep a credential for anything else — it is not a secret store, and it does not
  cover registries, npm tokens or ssh.
- It changes **nothing** when the socket is not mounted: `entrypoint.sh` skips the setup, no helper
  is configured, and the deployment behaves exactly as before.

### Configure it

```yaml
environment:
  - GIT_BROKER_SOCKET=/run/git-broker/broker.sock
  - GIT_BROKER_REQUIRE=1 # fail closed instead of falling back to another helper
volumes:
  - ${GCB_SOCKET_DIR:-/opt/idsh-host/gcb-socket}:/run/git-broker:ro
```

Keep that directory outside the checkout and every dsh-writable mount: source-root approval checks
refuse a socket inside the checkout, and the startup check cannot inspect bind mounts. The broker
overlay supplies this mount and `GIT_BROKER_SOCKET` for the containerized broker; add them to your
own compose file only when the broker is supervised on the host. `GCB_SOCKET_DIR` must stay
consistent between the shell, Compose's active environment file and the host broker; see
the [host-broker README](packages/host-broker) for host config, `host.layout`, socket permissions and
the full migration procedure.

Source-root dev builds require an approving review from a repository owner, member or collaborator
on the PR's current head, read through the host-side gcb socket (`--gcb-socket`); main-root builds
do not require gcb. The deployment's gcb configuration must also deny `pr:review` approve for the
deployment repository, so a route inside dsh cannot submit that approval itself. Use nested YAML in
the credential broker's configuration (top-level `actions`, or under `hosts.<host>`):

```yaml
actions:
  pr:review:
    denyApprove:
      - owner/repo
```

Both the socket daemon and `gcb host` must run a gcb build that supports the field; an older process
accepts the config but ignores it. See the credential broker's README for the policy and its tests.

The socket is owned by the broker's user and is not world-writable, so `PUID`/`PGID` must be the
uid/gid the broker runs as — a directory ACL does not help, since access is checked on the socket
itself.

A recreate through the broker verifies what it created. Success needs compose to exit zero, the
container it created to be `running` with `health=healthy`, and — when the operation knows it — that
container to run the image it was supposed to: the built `:dev`, the current `:dev`, or a
rollback's target. A non-zero compose is a failure even if a container looks fine. On failure it
restores the image that was running — the recorded one only when nothing was — with `deploy.main`
using the image recorded before its own build. One case is deliberately left alone: when compose
fails but the container is unchanged and healthy, nothing is restored, because the image already
running is the one a rescue would use — a tag-and-up could only reproduce the same container. The
compose file therefore has to declare a health check — `docker-compose.example.yml` carries the one
this deployment uses (curl, the address dsh bound, `--noproxy`, and 200/401/3xx accepted — a 5xx is
not an answer that proves it is up). A container with no health status at all counts as failed, and
the reason is written to the broker's `compose.log`.

`docker exec -u app dsh gcb probe --repo owner/repo` answers the broker's decision — exit 0 allowed,
1 denied, 3 unreachable — with the credential reduced to a fingerprint, so its output is safe to
share. `gcb setup` also rewrites `git@github.com:` remotes to https **inside the container only** —
the host's ssh workflow is untouched — so a deployment that mounts its own ssh key loses the ssh
remote form there.

For local development with the dev image and the broker's local client build, see
[`DEVELOPMENT.md`](./DEVELOPMENT.md).

## Notes

- **Runs as your host user** — the container starts as root, re-points its `app` account to
  `PUID`/`PGID`, fixes ownership of the home skeleton (leaving bind mounts alone), then drops
  privileges with `setpriv`. Files in the mounts are owned by you, not a container uid.
- **One-off commands** — `docker exec` lands as root; use `docker exec -u app …` for a shell as the
  working user, or `docker exec dsh dsh …` for arbitrary dsh invocations. Extra
  `docker run <image> <args>` are appended after dsh's web flags, so they can't override
  `--profile web`.
- **Sandbox** — dsh's file sandbox needs user namespaces or Landlock. On hosts without them (e.g.
  Synology's 4.4 kernel), either set `DSH_PERMISSION_MODE=danger-full-access`, or approve the
  `danger-full-access` escalation when prompted in the UI.
- **Plugins** — the image bakes a profile when it is built: dsh's own `web` template plus its
  companion packages installed from npm by name — [`@idsh/remote-access`](packages/remote-access/),
  [`@idsh/privileged-ui`](packages/privileged-ui/) (the settings page over the LAN),
  [`@idsh/mobile`](packages/mobile/) and [`@idsh/forge-gcb`](packages/forge-gcb/) (the
  change-request panel's GitHub provider, reading through the gcb socket instead of a container
  `gh`). The image also installs the official change-request bundle before those packages. A
  deployment without a profile starts from that one; an existing profile keeps those packages as
  the image declares them — a package the image links (the dev image's built checkout under
  `/opt/dsh/packages`) is always put back to that link, whatever version is installed there, while
  a package the image copies from the registry (the published image) is restored when missing,
  broken or below the image's version, compared by each package's own `package.json`. A copied
  package at that version or above is left alone, which is where a pinned version or a fork lives. A package is
  turned off by dropping it from the bundle list (the UI's Plugins page), not by uninstalling it.
  Plugins live in the `.dsh` mount and survive recreations. A plugin may declare its own runtime
  packages in `dependencies`: the published image installs them with the plugin, while the dev
  image installs the workspace's production graph at `/opt/dsh` from the root lockfile, without
  dsh's own `@deepseek-ai/*` peers, so linked plugins and a mounted built checkout resolve them
  there.
- **Remote exposure** — what reaches the UI is the address the entrypoint binds and the port you
  publish: a published port forwards to that address, and the bind also puts it into dsh's
  browser-trust fence. Put TLS and auth (or a VPN) in front unless that network is trusted; see
  [`@idsh/remote-access`](packages/remote-access/)'s README for what the package itself does.
- **HTTPS reverse proxy** — if you front this with nginx, keep the `Host` header intact
  (`proxy_set_header Host $http_host;`) so the browser-trust fence passes, and add WebSocket upgrade
  headers.

## Sponsors and Backers

[![Sponsors and Backers](https://raw.githubusercontent.com/1stG/static/master/sponsors.svg)](https://github.com/sponsors/JounQin)

### Sponsors

| 1stG                                                                                                                   | RxTS                                                                                                                   | UnTS                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| [![1stG Open Collective sponsors](https://opencollective.com/1stG/organizations.svg)](https://opencollective.com/1stG) | [![RxTS Open Collective sponsors](https://opencollective.com/rxts/organizations.svg)](https://opencollective.com/rxts) | [![UnTS Open Collective sponsors](https://opencollective.com/unts/organizations.svg)](https://opencollective.com/unts) |

### Backers

| 1stG                                                                                                                | RxTS                                                                                                                | UnTS                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| [![1stG Open Collective backers](https://opencollective.com/1stG/individuals.svg)](https://opencollective.com/1stG) | [![RxTS Open Collective backers](https://opencollective.com/rxts/individuals.svg)](https://opencollective.com/rxts) | [![UnTS Open Collective backers](https://opencollective.com/unts/individuals.svg)](https://opencollective.com/unts) |

## License

[MIT](LICENSE) © [JounQin](https://github.com/JounQin)
