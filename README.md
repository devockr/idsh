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

| Package                                          | Description                                                                   | Version                                                                                                           |
| ------------------------------------------------ | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| [`@idsh/mobile`](/packages/mobile)               | Touch CSS, Enter as a line break, and the home-screen icon                    | [![npm](https://img.shields.io/npm/v/@idsh/mobile.svg)](https://www.npmjs.com/package/@idsh/mobile)               |
| [`@idsh/privileged-ui`](/packages/privileged-ui) | The settings page and DeepSeek account sign-in over a non-loopback origin     | [![npm](https://img.shields.io/npm/v/@idsh/privileged-ui.svg)](https://www.npmjs.com/package/@idsh/privileged-ui) |
| [`@idsh/remote-access`](/packages/remote-access) | Keeps the UI's multiplexed WebSocket alive across a stalled connection        | [![npm](https://img.shields.io/npm/v/@idsh/remote-access.svg)](https://www.npmjs.com/package/@idsh/remote-access) |
| [`@idsh/host-broker`](/packages/host-broker)     | The host side of `@idsh/host-ops`: a typed, audited socket (not a dsh plugin) | [![npm](https://img.shields.io/npm/v/@idsh/host-broker.svg)](https://www.npmjs.com/package/@idsh/host-broker)     |
| [`@idsh/host-ops`](/packages/host-ops)           | The dsh tools that ask the host broker over a unix socket                     | [![npm](https://img.shields.io/npm/v/@idsh/host-ops.svg)](https://www.npmjs.com/package/@idsh/host-ops)           |
| [`@idsh/forge-gcb`](/packages/forge-gcb)         | The dsh GitHub forge provider backed by gcb, without gh in the container      | [![npm](https://img.shields.io/npm/v/@idsh/forge-gcb.svg)](https://www.npmjs.com/package/@idsh/forge-gcb)         |

## Documentation

The plan for the next version is in [`ROADMAP.md`](./ROADMAP.md): reaching the host, the LAN and
the router, and deploying through the same channel. Phase 1 has started:
[`@idsh/host-broker`](/packages/host-broker) is the host side, and
[`@idsh/host-ops`](/packages/host-ops) turns that table into dsh tools.

`pnpm docs:dev` serves this README, `ROADMAP.md`, `CHANGELOG.md`, each package's `README.md` and
`CHANGELOG.md`, and the image's changelog; `pnpm docs:build` writes a static copy to `dist/`. The
Markdown files are the source — there is nothing to keep in sync.

## Requirements

- Docker with BuildKit and Docker Compose **2.24.4+** (the channel overlays use `!reset`), plus
  Node.js **≥24** and pnpm **12.16.1** — the pins in `package.json` — with `pnpm install --frozen-lockfile`
  run once in the checkout.

## Getting started

Before the first `docker compose up` — on either channel — create the host broker's state directory
as the user who runs the broker:

```sh
# mode 700 too: with umask 0002 'mkdir -p' gives 0775, which the broker refuses as group-writable
install -d -m 700 ~/.local/state/idsh-host

# already root-owned from an earlier rootful 'compose up'?
sudo chown -R "$(id -u):$(id -g)" ~/.local/state/idsh-host
chmod 700 ~/.local/state/idsh-host
```

Compose creates a missing bind source as root, and the broker then cannot write its socket, its audit
or a build's log there — a deployment that looks healthy until the first operation needs the broker.

1. Provide the host uid/gid (export them, or drop them in a `.env`
   in this directory):

   ```sh
   export UID            # both shells define the real UID
   export GID="$(id -g)" # bash defines only UID; zsh defines GID too
   ```

   `.env` is gitignored, so it is safe to keep in the working directory.

   The DeepSeek API key is **not** an environment variable: add it once the container is up, in the
   web UI's settings. It is kept in the state directory, so it survives a rebuild and never reaches
   the image or the process environment.

2. Create your compose file from the template and start the development channel.

   ```sh
   cp docker-compose.example.yml docker-compose.yml
   pnpm install --frozen-lockfile
   deploy_dir="${GCB_DEPLOY_DIR:-$HOME/.broker-host}"
   # Compose, these commands, and idsh-host (--gcb-deploy-dir or gcb.deployDir) must use the
   # same directory. Export GCB_DEPLOY_DIR in this shell for the commands here (a value only in
   # .env is invisible to the shell). For broker-driven Compose, set the same value in the
   # broker's environment before startup or in Compose's active env file (without a stale
   # inherited override); environment values override .env.
   mkdir -p .dsh "$deploy_dir/log" "$deploy_dir/user.refresh.lock"
   # Set GCB_SOCKET_DIR to the socket directory idsh-host uses: for a new deployment this is
   # "$HOME/.local/state/idsh-host/gcb-socket"; use the configured directory for an existing one.
   export GCB_SOCKET_DIR="$HOME/.local/state/idsh-host/gcb-socket"
   install -d -m 700 "$GCB_SOCKET_DIR"
   # .dsh: dsh state; the socket directory is host-only, owner-only and dedicated to the socket
   # (dsh mounts it read-only); every parent directory must be host-controlled and outside every
   # dsh-writable mount. Keep GCB_SOCKET_DIR set to this directory in .env (or export it in every
   # later deployment shell); exported variables override .env and COMPOSE_ENV_FILES.
   # the broker container needs its config and key in the deployment directory first:
   #   gcb init --mode sidecar --dir "$deploy_dir" ...   (see the broker's README)
   # after `gcb authorize`, add the user.refresh and user.refresh.lock mounts to your own
   # docker-compose.yml (both stanzas are in the broker overlay's header)
   # for public-read authorization, also create the public token if absent and its lock directory
   # (run as the broker user) and add their stanzas from the same header:
   #   mkdir -p "$deploy_dir/public.refresh.lock"
   #   [ -e "$deploy_dir/public.refresh" ] || install -m 600 /dev/null "$deploy_dir/public.refresh"
   # configure idsh-host with the same directory via --gcb-deploy-dir or gcb.deployDir;
   # gcb.authorize reads the token and lock from there
   # and its two images: the dev image copies the client from one of them
   (cd ../git-credential-broker && docker build --target client -t code-vaults/gcb-client:dev . \
     && docker build --target host -t code-vaults/gcb-host:dev .)
   pnpm dev    # builds :base and then :dev from this checkout
   # Before starting, check with the same -f files and environments that both /run/git-broker
   # bind sources resolve to "$GCB_SOCKET_DIR" and the user.refresh/public.refresh bind sources
   # resolve to "$deploy_dir":
   #   GCB_IMAGE=code-vaults/gcb-host:dev docker compose -f docker-compose.yml \
   #     -f docker-compose.broker.yml -f docker-compose.dev.yml config
   GCB_IMAGE=code-vaults/gcb-host:dev docker compose -f docker-compose.yml \
     -f docker-compose.broker.yml -f docker-compose.dev.yml up -d --no-build
   ```

   That is the development channel. Without the broker checkout, `Dockerfile.dev` takes its client
   from a published image instead (`--build-arg GCB_CLIENT_IMAGE=ghcr.io/code-vaults/gcb-client:<tag>`),
   and `GCB_IMAGE` can name a published broker; its config and key still come from the
   deployment directory.
   A long-lived deployment does not build at all: it runs the pinned images from
   `docker-compose.prod.yml` — see `pnpm deploy:prod` below.

   The copy is the base; `docker-compose.broker.yml` defines the credential broker
   (its config, key, `user.refresh` and, for public reads, `public.refresh` come from the
   deployment directory, `~/.broker-host` unless `GCB_DEPLOY_DIR` says otherwise; see the
   broker's own README). **A fresh checkout without that directory**
   can still deploy: run `gcb init`/`gcb authorize` (`--public` for the public-read OAuth App)
   there once, or drop the broker file and supervise the
   broker on the host — the file's own header says how. The channel overlay picks the
   images (`:dev` here;
   `docker-compose.prod.yml` is the pinned production pair). **Running the broker in
   its container is the recommended shape** — one definition, one lifecycle with the
   deployment, and the socket in a host-only directory
   (`~/.local/state/idsh-host/gcb-socket`, unless `GCB_SOCKET_DIR` says otherwise) that
   `gcb` mounts read-write and `dsh` mounts read-only. A host-supervised
   broker is still supported: drop the broker file — and with it the IPv6 network
   settings it carries — **bind-mount its host-only socket directory read-only into the
   container** (`- ${GCB_SOCKET_DIR:-${HOME}/.local/state/idsh-host/gcb-socket}:/run/git-broker:ro`)
   and set `GIT_BROKER_SOCKET` to the path **inside the container**
   (`/run/git-broker/broker.sock`), not the host's. Keep that directory outside the
   checkout and every dsh-writable mount; `entrypoint.sh` runs `gcb setup` only when
   that path exists.

   This command is the **dev channel**, which is why its broker image is inline: a
   long-lived deployment pins both images in `.env` instead (`IDSH_IMAGE` and
   `GCB_IMAGE`, see `docker-compose.prod.yml`), and that pin must not be mistaken
   for the dev channel's image. `pnpm deploy:dev` passes
   `code-vaults/gcb-host:dev` only when `GCB_IMAGE` is unset — an exported value
   wins, so `unset GCB_IMAGE` (or set it to the dev image) if the shell carries a
   production pin.

   `docker-compose.yml` itself is gitignored: it is the copy that carries your
   own hostnames, LAN addresses and proxy settings, which do not belong in a
   published repository.

   The template mounts only dsh's own state; add what you want (see Ports and volumes).

3. Grab the one-time token from the logs:

   ```sh
   docker compose logs dsh
   # dsh web: http://<the address it bound>:3080/?token=...
   #   take the token from that line; the address in it is the one inside the container,
   #   so open it through the published port as in the next step (`--public-url` replaces
   #   the address when set, and then the logged URL is the one to open)
   ```

4. Open it on the Docker host (the port is published on `15080`, on loopback):

   ```
   http://127.0.0.1:15080/?token=<token>
   ```

   It answers on the host only: the template binds the published port to `127.0.0.1`, so reach it
   from a browser on that machine or through a reverse proxy there. Publishing it on every interface
   is the one-line change described under Ports and volumes.

The entrypoint decides what the server binds: it hands dsh this container's own address, which is
the address a published port forwards to — a listener on `127.0.0.1` _inside_ the container cannot
receive such a connection. An explicit `--host` wins and `DSH_BIND_HOST` overrides the choice; set
`DSH_BIND_HOST=127.0.0.1` to keep the server on loopback, where a published port cannot reach it and
you go through the container's own network namespace instead (`docker exec`, or
`docker run --network container:dsh`). Binding one address means every LAN address reaches the UI
once the port is published; read [`@idsh/remote-access`](packages/remote-access/)'s security notes
before exposing it.

The image also bakes that package into a fresh profile, where its live job is the UI's multiplexed
WebSocket: it raises the heartbeat interval so the connection survives a stall. Its `0.0.0.0`
fallback for the bind is unreachable, because the entrypoint already defines the address and
0.2.1-alpha.2 and later refuse the wildcard wherever it comes from. Disabling the package — the
UI's Plugins page, or dropping it from `dsh.profile.bundles` — therefore no longer returns the
server to loopback; `DSH_BIND_HOST` is what does that. Nothing is uninstalled either way, since a
package the image declares is put back on the next start.

The token rotates on every restart.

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

At boot the registry is written into `~/.npmrc`, `~/.yarnrc` and `~/.yarnrc.yml` (corepack
and node-gyp mirrors follow), not into the environment — so a project that pins its own
registry still wins. `NPM_CONFIG_REGISTRY` and `YARN_NPM_REGISTRY_SERVER` are therefore
**not read**; drop them from old compose files. Variables with no default are passed through
by name, so an unset one stays unset rather than becoming empty.

Ports and volumes:

- `127.0.0.1:15080:3080` — host port `15080` → dsh's internal web server (`3080`), bound to
  loopback so only a reverse proxy on the host reaches it. Widen it to `15080:3080` to publish the
  port itself; then whatever authority that port is reached on has to be trusted by the fence.
- `./.dsh` → `/home/app/.dsh` — dsh state, credentials and package-manager caches
  (persist). This is the template's only mount.
- Add the rest yourself, for example `./workspace:/home/app/Workspaces` for a
  workspace or `./ssh:/home/app/.ssh` for an ssh config. The template deliberately
  prescribes none.
- `${GCB_SOCKET_DIR:-${HOME}/.local/state/idsh-host/gcb-socket}:/run/git-broker:ro` — optional: the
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
App's permissions say what a push may touch. `gcb setup` writes the deployment user's `~/.gitconfig` and the helper's own socket/CA
files — configuration, never a credential.

The image ships the client, not a wrapper for every other tool: what an agent uses is `gcb pr`,
`gcb gh`, `gcb logs` and `gcb run`, which talk to the same socket, so the API calls it chooses to
make do not need a second credential either.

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
  - ${GCB_SOCKET_DIR:-${HOME}/.local/state/idsh-host/gcb-socket}:/run/git-broker:ro
```

Keep that directory outside the checkout and every dsh-writable mount: source-root approval checks
refuse a socket inside the checkout, and the startup check cannot inspect bind mounts. The broker
overlay supplies this mount and `GIT_BROKER_SOCKET` for the containerized broker; add them to your
own compose file only when the broker is supervised on the host.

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

Both the socket daemon and `gcb host` must run a gcb build that supports the field; an older
process accepts the config but ignores it. See the credential broker's README for the policy and
its tests.

The socket is owned by the broker's user and is not world-writable, so `PUID`/`PGID` must be the
uid/gid the broker runs as — a directory ACL does not help, since access is checked on the socket
itself.

A recreate through the broker verifies what it created. Success needs compose to exit zero, the
container it created to be `running` with `health=healthy`, and — when the operation knows it —
that container to run the image it was supposed to: the built `:dev`, the current `:dev`, or a
rollback's target. A non-zero compose is a failure even if a container looks fine. On failure it restores the image that was running — the recorded one only
when nothing was — with `deploy.main` using the image recorded before its own build. One case is
deliberately left alone: when compose fails but the container is unchanged and healthy, nothing is
restored, because the image already running is the one a rescue would use — a tag-and-up could only
reproduce the same container. The compose file therefore has to declare a health check —
`docker-compose.example.yml` carries the one this deployment uses (curl, the address dsh bound,
`--noproxy`, and 200/401/3xx accepted — a 5xx is not an answer that proves it is up). A container with no health status at
all counts as failed, and the reason is written to the broker's `compose.log`.

`docker exec -u app dsh gcb probe --repo owner/repo` answers the
broker's decision — exit 0 allowed, 1 denied, 3 unreachable — with the credential reduced to a
fingerprint, so its output is safe to share.

`gcb setup` also rewrites `git@github.com:` remotes to https **inside the container only** — the
host's ssh workflow is untouched — so a deployment that mounts its own ssh key loses the ssh remote
form there.

For development, the dev image carries the broker's **local** client build
(`code-vaults/gcb-client:dev`, built from that checkout), and `docker-compose.broker.yml` defines the
broker as the `gcb` service (its image comes from `GCB_IMAGE`: `code-vaults/gcb-host:dev` from that
checkout here, or a pinned `sha-<commit>`/`<version>` for a long-lived deployment). The socket lives
in a host-only directory (`${GCB_SOCKET_DIR:-${HOME}/.local/state/idsh-host/gcb-socket}`) that `gcb`
mounts read-write and `dsh` mounts read-only at `/run/git-broker`. Keep it outside the checkout and
every dsh-writable mount, and dedicated to the socket: dsh mounts the whole directory read-only.
Create it by hand with `install -d -m 700` using a literal path or a `GCB_SOCKET_DIR` exported in
the shell (shell expansion does not read `.env`; a `.env` entry only feeds Compose); keep it
writable only by the owner, not
group- or world-writable. Every parent path component must also be host-controlled—owned by the
gcb user or root, and not group- or world-writable unless it is a sticky directory such as
`/tmp` that already contains the owned socket directory; a missing component beneath a group- or
world-writable parent is refused—so no other host user can rename the directory and replace the
socket. Keep the whole path
outside every dsh-writable mount. The pre-flight refuses to remove the
deployment when the socket or log directory is missing. The shared overlay's socket name is always
`broker.sock`, because the gcb sidecar binds `/run/git-broker/broker.sock`. Point the host broker's
`--gcb-socket` (or `gcb.socket` in the host config) at `<GCB_SOCKET_DIR>/broker.sock`; broker-driven
Compose calls then set `GCB_SOCKET_DIR` to that directory. A manual Compose call must export the
same directory as `GCB_SOCKET_DIR` in its shell, even when it is the default
(`$HOME/.local/state/idsh-host/gcb-socket`); exported values take precedence over `.env` and
`COMPOSE_ENV_FILES`. Keep that target in `.env` (or the active `COMPOSE_ENV_FILES` file) or export
it before every later deployment command; do not leave a stale value. When the host broker is started with
`--gcb-socket`, it
refuses a directory holding anything other than the socket named by that flag,
an entry of that name that is not a socket, a directory or parent owned by another user, or
group- or world-writable permissions on the directory or a non-sticky parent, or a missing
component beneath a group- or world-writable parent; it cannot inspect Compose mounts, so a
Compose-only deployment must keep the directory dedicated itself.

A host config (`idsh-host --config <file>`, YAML) may supply the broker options; with it,
`host.layout` previews and `host.layout.apply` writes the comment-preserving `gcb.socket` edit and
creates the directory `0700`, keeping the effective socket filename: the `--gcb-socket` filename
when that flag is set, otherwise `gcb.socket`, otherwise `broker.sock`; remove or update an
overriding `--gcb-socket` flag, restart the
broker so it loads the config, and recreate `dsh` and `gcb` together. Before a manual recreate after
`host.layout.apply`, run `docker compose config` with the same `-f` files and exported environment
as the recreate and confirm both `/run/git-broker` bind sources resolve to the edited directory;
container health alone does not detect a wrong mount. The manual steps below remain for deployments
without a host config.

Moving broker options from flags into `--config` also means container image rollback is not host
startup rollback: keep or reconstruct the old flag-based `idsh-host` unit, and match
`GCB_SOCKET_DIR` to the old socket directory before downgrading.

Moving the socket directory is a migration. Choose the target directory (the default is
`$HOME/.local/state/idsh-host/gcb-socket`), export it as `GCB_SOCKET_DIR` in the shell for the
migration commands (shell expansion does not read `.env`), and create it with
`install -d -m 700 "$GCB_SOCKET_DIR"`, owned and writable only by the user gcb runs as, with every
parent component host-controlled and outside every dsh-writable mount. Update or remove any
`GCB_SOCKET_DIR` in `.env` or the active `COMPOSE_ENV_FILES` file so it holds the target, or export
the target before every later deployment command; do not leave a stale value. Restart it with the
new `--gcb-socket`, then recreate `dsh` and `gcb` together with the same exported value. Before a
manual recreate, run `docker compose config` with the same `-f` files and exported environment as
that recreate, and confirm both `/run/git-broker` bind sources resolve to that directory; container
health alone does not detect a wrong mount. Broker-driven Compose derives `GCB_SOCKET_DIR` from the
configured socket and sets it itself. Keep the host socket path within the Unix-socket pathname limit
(about 107 bytes). In the dev channel run `deploy.recreate` (it merges `docker-compose.dev.yml` and
recreates the whole project); keep `GCB_IMAGE` set in the broker's environment or `.env`
(`code-vaults/gcb-host:dev` from that checkout), or Compose cannot resolve the gcb image. In
production recreate the full project with `docker-compose.prod.yml`
— `pnpm deploy:prod` recreates only `dsh`, and `deploy.recreate` always merges the dev overlay and
runs `:dev`:

```sh
# Export GCB_SOCKET_DIR to the socket directory (even when it is the default) before this command,
# and keep that target in .env or export it before every later deployment command:
env UID="$(id -u)" GID="$(id -g)" docker compose \
  -f docker-compose.yml -f docker-compose.broker.yml -f docker-compose.prod.yml config
# Confirm both /run/git-broker bind sources resolve to "$GCB_SOCKET_DIR", then recreate:
env UID="$(id -u)" GID="$(id -g)" docker compose \
  -f docker-compose.yml -f docker-compose.broker.yml -f docker-compose.prod.yml \
  up -d --no-build --force-recreate --remove-orphans
```

With a host-supervised broker (no `docker-compose.broker.yml` in the checkout), restart it with the
new socket and recreate `dsh`; a custom socket basename is allowed there. Set `GIT_BROKER_SOCKET` to
that same in-container path (for example `/run/git-broker/approval.sock`) before recreating `dsh`,
or `gcb setup` will skip the missing socket. Never migrate with `gcb.update` or another
service-filtered recreate: it leaves `dsh` and `gcb` on different socket directories. The broker
refuses a `gcb.update` when the running `dsh` mounts a different directory at `/run/git-broker` or
when its mount cannot be read, and a failed full recreate reports when the two containers ended up on
different socket directories so the recreate can be rerun. If a full recreate fails or is interrupted after `gcb` moved, rerun it (or
restore the old directory and topology); an image rollback does not move the socket directory back.
One broker serves the host,
so it replaces a standalone deployment rather than being added next to one; when the broker is
supervised elsewhere, drop the service **and `dsh`'s `depends_on` entry** — compose refuses a
dependency on a service that is not defined. `dsh` otherwise waits for the containerized broker's
healthcheck (`service_healthy`) to see the socket before starting.

## Releasing

The companion packages under `packages/` are released with
[changesets](.changeset/README.md). A pull request that changes one carries a changeset
(`pnpm changeset`); merging it to `main` lets the [`Release`](.github/workflows/release.yml)
workflow collect every pending changeset into one "Version Packages" pull request, and merging
**that** publishes the bumped packages to npm. The `version` field in a package's manifest is an
output of that flow, not something to edit by hand.

What the images bake moves with that release: `pnpm run version` runs
[`tools/sync-image-pins.mts`](tools/sync-image-pins.mts), so the version pull request bumps the
`dsh plugin …` lines in `Dockerfile` to the versions it is releasing. The image keeps a version of its
own in [`image/`](image/), a private package that only carries it, and a release that changes what
the image bakes bumps it in one of its changesets — CI refuses a release where none does. When that
version moves, the workflow builds the image and pushes it to `ghcr.io/devockr/idsh` and to
`devockr/idsh` on Docker Hub as `:latest`, `:sha-<commit>` and `:<version>`, so a deployment can pull
it instead of building. `pnpm deploy:prod` (`pnpm deploy:prod:dry` first) deploys the pins from
[`docker-compose.prod.yml`](docker-compose.prod.yml) — `IDSH_IMAGE` and `GCB_IMAGE`, read from
the shell or the deployment's `.env` — pulling them and verifying the container it created runs
that image and is healthy. It never builds: the image is the one a release published, and the
published stage installs its plugins **strictly**, so it cannot exist while one of them is
unpublished. Until they are, the path is `pnpm deploy:dev`, which builds from `packages/`. GHCR creates every new package **private**: it inherits the linked
repository's _permissions_, not its visibility. So flip `idsh` to public once (package settings, then
Danger Zone — it cannot be made private again), or pull with a token. Docker Hub needs neither: a
repository there is public by default.

The package page lists `unknown/unknown` rows beside `amd64` and `arm64`: those are the build's
provenance and SBOM attestations, written into the same manifest list with no platform of their own.
They are what lets a digest be traced back to the commit and workflow that produced it.

## Notes

- **Runs as your host user** — the container starts as root, re-points its `app`
  account to `PUID`/`PGID`, fixes ownership of the home skeleton (leaving bind
  mounts alone), then drops privileges with `setpriv`. Files in the mounts are
  owned by you, not a container uid.
- **One-off commands** — `docker exec` lands as root; use `docker exec -u app …`
  for a shell as the working user, or `docker exec dsh dsh …` for arbitrary dsh
  invocations. Extra `docker run <image> <args>` are appended after dsh's web
  flags, so they can't override `--profile web`.
- **Sandbox** — dsh's file sandbox needs user namespaces or Landlock. On hosts without them (e.g. Synology's 4.4 kernel), either set `DSH_PERMISSION_MODE=danger-full-access`, or approve the `danger-full-access` escalation when prompted in the UI.
  - **Plugins** — the image bakes a profile when it is built: dsh's own `web` template plus its companion packages — [`@idsh/remote-access`](packages/remote-access/), [`@idsh/privileged-ui`](packages/privileged-ui/) (the settings page over the LAN, which the image used to `sed` into dsh), [`@idsh/mobile`](packages/mobile/) (the touch CSS, Enter as a line break, and the home-screen icon) and [`@idsh/forge-gcb`](packages/forge-gcb/) (the change-request panel's GitHub provider, reading through the gcb socket instead of a container `gh`) — installed from npm by name (the dev image, what we run locally, bakes this checkout's `packages/` as `link:`s instead). The image also installs the official change-request bundle before those packages, because the gcb provider's patch disables its stock `forge-github` row. A deployment without a profile starts from that one; an existing profile keeps those packages at the version the image declares — compared by each package's own `package.json` — putting back anything missing, broken or below it, exactly as the image installed it (a link in the dev image, where a built checkout mounted at `/opt/dsh/packages` is what runs — edit, rebuild, restart; files otherwise). Anything at that version or above is left alone, which is where a pinned version or a fork lives, and a package is turned off by dropping it from the bundle list (the UI's Plugins page), not by uninstalling it. Plugins live in the `.dsh` mount and survive recreations.
- **UI probe** — `node tools/dev/ui-probe.mts` boots a throwaway instance in an isolated `$DSH_HOME` and drives it with a real browser, so a client plugin's runtime behaviour can be checked without touching the live profile. It installs the plugin set the image baked — what a deployment gets — and `--install <pnpm-spec>` adds to or replaces that, which is how a checkout or a candidate package is probed; `--bare` starts from the shipped template alone, for narrowing down which plugin is at fault. It needs the `:dev` image — `pnpm dev` builds it from a checkout, and `docker-compose.dev.yml` carries the browser settings it reads, which needs Compose 2.24.4+ for its `!reset` tag — which is the one carrying the browser libraries; `--no-browser` skips the browser and checks the served boot graph instead.
- **Remote exposure** — what reaches the UI is the address the entrypoint binds and the port you publish: a published port forwards to that address, and the bind also puts it into dsh's browser-trust fence. Put TLS and auth (or a VPN) in front unless that network is trusted; see [`@idsh/remote-access`](packages/remote-access/)'s README for what the package itself does.
- **HTTPS reverse proxy** — if you front this with nginx, keep the `Host` header intact (`proxy_set_header Host $http_host;`) so the browser-trust fence passes, and add WebSocket upgrade headers.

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
