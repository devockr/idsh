# @idsh/host-broker

The host side of `@idsh/host-ops`: a **typed, audited operation table** behind a unix socket, so
the agent container never holds a host credential.

`ROADMAP.md` at the repository root is the plan; this package is its first slice. It runs on the
host as the deployment's user and answers questions about that host. There is no shell: every
operation reads from a **fixed source** — a known log, a known kernel file, one known program —
with a small set of validated arguments.

## Run it

```text
idsh-host [--config <file>] [--socket <path>] [--audit <path>] [--log-dir <dir>] [--proc-dir <dir>]
           [--container <name>] [--docker <path>] [--git <path>]
           [--ip <path>] [--ss <path>] [--pnpm <path>] [--npm <path>] [--checkout <dir>]
           [--gcb-checkout <dir>] [--gcb-compose <file>] [--gcb-probe-repo <owner/name>]
           [--gcb-socket <path>]
```

Both paths belong **outside every bind mount**, and the host's scheduler is what keeps the process
alive:

### Host config

`--config <file>` reads a host-only YAML file with the same options in camelCase: `socket`, `audit`,
`logDir`, `procDir`, `container`, `docker`, `git`, `ip`, `ss`, `systemctl`, `pnpm`, `npm`,
`checkout`, `rateLimit`, `execTimeout`, and nested `gcb` (`checkout`, `deployDir`, `host`, `compose`,
`service`, `probeRepo`, `socket`, `clientImage`). Explicit flags override the file; private paths
(socket, audit, state and checkout paths) must be absolute, unknown keys and wrong types are
refused, `gcb.compose` accepts a list or a comma-separated string, and a list entry must not contain a
comma. Keep the config outside
every dsh-writable mount; with `--checkout` configured, startup refuses the file inside that
checkout.

When a host config names `gcb.socket` (or `--gcb-socket` is passed), broker-driven Compose calls
set `GCB_SOCKET_DIR` to that socket's directory, so the deployment mounts the same directory the
broker validates. Without either, Compose inherits the broker's environment and `.env` as before.
A manual Compose command is not run by the broker; it must export `GCB_SOCKET_DIR` to the same
directory in its shell, even when that is the default
`$HOME/.local/state/idsh-host/gcb-socket`. Exported variables take precedence over `.env` and
`COMPOSE_ENV_FILES`. Keep that target in `.env` (or the active `COMPOSE_ENV_FILES` file) or export
it before every later deployment command; do not leave a stale value.

Moving broker options from flags into `--config` changes how `idsh-host` starts, so a binary
rollback alone is not a full rollback to flag-based startup. Keep or reconstruct the old
flag-based unit, and match `GCB_SOCKET_DIR` to the socket directory the old binary and Compose use
before downgrading.

A source-root dev build also needs `--gcb-socket`: the host-side gcb socket used to read PR
approvals. Keep that socket outside every dsh-writable mount, for example in a dedicated
subdirectory of the host-broker's state directory; run gcb with its socket in a host-only directory
(mount it read-only into dsh if the container needs it for git or forge access) and pass the host
path here. dsh mounts the whole socket directory read-only, so keep it dedicated to the socket:
when `--gcb-socket` is set, startup refuses any other entry, a non-socket entry with that name, or
group- or world-writable directory permissions; Compose's own mount is not inspected by that check.
Every parent path component must be host-controlled—owned by the gcb user or root, and not group-
or world-writable unless it is a sticky directory such as `/tmp` that already contains the owned
socket directory—and outside every dsh-writable mount, so no other host user can rename the
directory and replace the socket. The startup check also refuses a path component owned by another
user, a non-sticky group-/world-writable parent, or a missing component beneath a group- or
world-writable parent.
When `--checkout` is configured, a path inside
the deployment checkout is refused at startup; the check compares resolved paths against `--checkout`
and cannot inspect bind mounts, so the operator must keep the socket outside every dsh-writable
mount. Source-root builds fail closed when the option is absent. Main-root builds do not require
gcb.

For example, give gcb a host-only socket directory such as
`~/.local/state/idsh-host/gcb-socket` by mounting it at `/run/git-broker` in the gcb service, mount
that directory **read-only** at `/run/git-broker` in dsh, set
`GIT_BROKER_SOCKET=/run/git-broker/broker.sock` for dsh, and start `idsh-host` with
`--gcb-socket ~/.local/state/idsh-host/gcb-socket/broker.sock`. The dsh container can connect to
that socket but cannot create, replace or unlink it. Keep every parent directory of the socket path
owned by the gcb user or root, not group- or world-writable unless sticky and already containing
the socket directory, and outside every dsh-writable mount. Pointing `--gcb-socket` at a socket inside
the checkout, including `.dsh/git-broker`, is refused rather than trusted. Broker-driven Compose
operations set `GCB_SOCKET_DIR` to the directory of the validated `--gcb-socket` or configured
`gcb.socket`; a manual Compose command must export the same value in its shell, even when the
directory is the default `$HOME/.local/state/idsh-host/gcb-socket`; exported variables take
precedence over `.env` and `COMPOSE_ENV_FILES`. Keep that target in `.env` (or the active
`COMPOSE_ENV_FILES` file) or export it before every later deployment command; do not leave a stale
value.
Keep that value on the same directory instead of mounting a second socket directory through a
separate override. The shared overlay always uses the
socket name `broker.sock`, because the gcb sidecar configuration binds
`/run/git-broker/broker.sock`; a host-supervised broker without the overlay may use any name, so
point `GIT_BROKER_SOCKET` at that same in-container path (for example
`/run/git-broker/approval.sock`) so `gcb setup` finds it. Moving the socket is a full-deployment
migration. With a host config, `host.layout` previews and `host.layout.apply` writes the
comment-preserving `gcb.socket` edit and creates the directory `0700`; the socket keeps its
effective filename: the `--gcb-socket` filename when that flag is set, otherwise `gcb.socket`,
otherwise `broker.sock`. Restart `idsh-host` to load
the new config. Explicit CLI flags override the config, so if the broker is started with
`--gcb-socket`, remove or update that flag before restarting; `host.layout.apply` only edits the
YAML file. Without a host config, choose the target directory (the default is
`$HOME/.local/state/idsh-host/gcb-socket`), export it as `GCB_SOCKET_DIR` in the shell for the
migration commands (shell expansion does not read `.env`), create it with
`install -d -m 700 "$GCB_SOCKET_DIR"`, keep it owned and writable only by the user gcb runs as (not
group- or world-writable), with every parent path component host-controlled and outside every
dsh-writable mount, and restart `idsh-host` with the new `--gcb-socket`; broker-driven Compose
derives `GCB_SOCKET_DIR` from that flag.
A manual Compose recreate must export `GCB_SOCKET_DIR` to that same directory in its shell, even
when it is the default; exported variables take precedence over `.env` and `COMPOSE_ENV_FILES`.
Keep that target in `.env` (or the active `COMPOSE_ENV_FILES` file) or export it before every later
deployment command; do not leave a stale value. Recreate `dsh` and `gcb` together from the channel's
Compose files with the same exported value. Before a manual recreate, run `docker compose config`
with the same `-f` files and exported environment as the recreate and confirm both
`/run/git-broker` bind sources resolve to that directory, since health alone does not detect a
wrong mount. Keep the host
socket path within the Unix-socket pathname limit (about 107 bytes). In
dev, `deploy.recreate` does that, with `GCB_IMAGE` set in the broker's environment or `.env`
(`code-vaults/gcb-host:dev` from that checkout) so Compose can resolve the gcb image; in production,
recreate the full project with `docker-compose.prod.yml` (the deployment README gives the command),
because `pnpm deploy:prod` recreates only `dsh` and `deploy.recreate` merges the dev overlay and
runs `:dev`. Never use `gcb.update` or a service-filtered recreate for a migration: `gcb.update`
refuses when the running `dsh` mounts a different directory at `/run/git-broker` or when its mount
cannot be read, and a failed full recreate reports when the two containers ended up on different socket directories. If the recreate
fails or is interrupted after `gcb` moved, rerun it (or restore the old directory and topology); an
image rollback does not move the socket directory back.

A user unit, so the broker runs as the same uid the socket is for:

```ini
# ~/.config/systemd/user/idsh-host.service
[Service]
ExecStart=%h/.local/bin/idsh-host --socket %h/.local/state/idsh-host/host.sock --audit %h/.local/state/idsh-host/audit.jsonl --checkout %h/Workspaces/idsh --gcb-socket %h/.local/state/idsh-host/gcb-socket/broker.sock
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
```

```sh
npm i -g --prefix ~/.local @idsh/host-broker
systemctl --user enable --now idsh-host
loginctl enable-linger "$USER" # keep it running without a login session
```

`Restart=always` is what makes `broker.update` work: that operation installs the new build, answers,
drains the requests in flight and exits, and the unit starts the new one. The drain waits up to five
seconds (`DRAIN_TIMEOUT_MS`); a request still running then is disconnected and its answer is lost,
though its audit line still lands when the request finishes — a deploy build or a long log read
should be allowed to finish first. Without a supervisor the
CLI still exits after the update, so the broker is gone rather than still running the old build.

How the update installs depends on what the process is running from — it reads its own entry. Run
from `--checkout` (`.../packages/host-broker/lib/cli.js`), it pulls and rebuilds there, so the unit
must start that file. Installed under a prefix with `bin/idsh-host`, it runs
`npm install --global --prefix <prefix> @idsh/host-broker@latest` for that same prefix.

A system unit would default to root, which changes both whose files it reads and who may open the
socket; do not use one. The unit's user also needs to reach the docker daemon, and the broker runs
`docker` from `PATH` — on DSM that is `/usr/local/bin/docker`, so pass `--docker /usr/local/bin/docker`.
`net.status` looks for `ip` in the places a deployment installs it (`/usr/bin/ip`, `/usr/sbin/ip`,
`/sbin/ip`, `/bin/ip`) and falls back to `ip` through `PATH`; a user unit's `PATH` need not carry
`/usr/sbin`, so `--ip /usr/sbin/ip` is the override. `net.sockets` does the same for `ss`
(`--ss`).

A directory the broker creates is `0700` and the socket is chmodded `0600`, so only the uid running
the broker can open it. An existing directory is not narrowed — the read-only fallback in
`ROADMAP.md` uses `0750` — but one that the container could write to is refused.

The broker reads no host credentials: the operations are host-local, and the router hop (phase 3)
will take its key from the same directory. `container.file` reads files inside the deployment
container with dsh's own identity, so it can return any file dsh itself can read — for example
`/home/app/.dsh/.credentials.yaml`, inside the `./.dsh:/home/app/.dsh` bind mount shown in
`docker-compose.example.yml`.

## The protocol

Newline-delimited JSON over a unix stream socket; one request per line, one response per line, in
request order. A line is capped at 16 KiB. A client should send one request at a time; the broker
tolerates a pipeline but pauses reading once sixteen answers are queued.

```json
{"id":"1","op":"log.tail","args":{"file":"messages","lines":50,"pattern":"error"}}
{"id":"1","ok":true,"result":"…"}
```

```json
{"op":"proc.read","args":{"file":"../etc/shadow"}}
{"ok":false,"error":{"code":"bad-argument","message":"file must be one of \"mdstat\", …"}}
```

A `truncated` field appears only when it is `true`, so a normal answer is exactly `{id, ok, result}`.
Error codes are stable: `bad-json`, `bad-request`, `unknown-op`, `bad-argument`, `unavailable`,
`timeout`, `too-many-requests`, `line-too-long`, `internal`. A refusal is audited like any other
request.

## Operations (first slice)

| op                  | behaviour                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `log.tail`          | the last lines of `messages`, `syslog` or `kern.log`, optionally filtered by a literal string                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `proc.read`         | `mdstat`, `loadavg`, `meminfo`, `uptime` or `vmstat`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `proc.list`         | the process table: pid, parent, state, resident set and command name, biggest first                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `service.status`    | one systemd unit's `Id`, load/active/sub state, unit-file state, main PID and exit status, via `systemctl show`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `docker.ps`         | the host's containers: names, image, state and status; `all` includes stopped ones                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `docker.inspect`    | one host container's state, health, restart count, exit, OOM and image, projected to fixed fields                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `docker.logs`       | the last `lines` of a host container's stdout and stderr, read with `docker logs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `container.file`    | reads one regular file inside the deployment container with the same identity dsh runs as (PUID/PGID, supplementary groups cleared, including root when PUID=0), with no shell or arbitrary exec; clears inherited `NODE_OPTIONS` before starting the root helper; one fixed in-container helper resolves the path, refuses `/proc` and `/sys`, opens the resolved target without following a final symlink and reads it; enforces the deadline in the container only while the container keeps `CAP_KILL`, bounds the output and validates the returned prefix as UTF-8, reporting a read beyond the cap as `truncated` |
| `net.status`        | the host's addresses, routes and neighbours, read with `ip`; `what` picks `addr`, `route` (IPv4 and IPv6), `neigh` or `all`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `net.sockets`       | the host's listening sockets and connections, read with `ss`; `what` picks `listen`, `connections` or `all` (the default)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `disk.usage`        | `df -h`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `run`               | one declared, read-only binary with an argv parsed against its declaration (no shell), a fixed PATH, and `dryRun` answering the verdict without running; confirmation required                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `broker.status`     | this broker: version, pid, start time, socket, audit file and checkout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `broker.update`     | updates the broker where its own entry lives — pull and rebuild from `--checkout`, or install the published package under an npm prefix — then exits for its supervisor                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `deploy.status`     | the deployment container: image, creation time and state                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `deploy.log`        | the tail of the deployment container log                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `deploy.versions`   | read-only: the container state and image, the `dsh` and `gcb` client versions, the sidecar and staged gcb host versions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `deploy.build`      | builds `:dev` from a PR head or an origin branch tip, keeping the previous image for rollback and reaping the `idsh.keep=1` images it made unnecessary; `target: base` rebuilds `devockr/idsh:base` from `main` instead (no rollback, no sweep)                                                                                                                                                                                                                                                                                                                                                                          |
| `deploy.main`       | builds the tip of `main` as `:dev` and recreates the container from it in the same call; pass the previewed `sha` to refuse a main that moved                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `deploy.source`     | resolves a build request — branch tip and `main` sha, or `main` alone — without building; the `preview` of `deploy.build` and `deploy.main`                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `deploy.image`      | resolves the image `deploy.recreate` or `deploy.rollback` would use, with its image id and build provenance labels, without changing anything; their confirmation preview                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `deploy.rollback`   | retags `:dev` to the image recorded before the last build and recreates from it; refuses a previewed target that moved                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `deploy.recreate`   | runs fixed `docker compose up -d --no-build` in `--checkout`; refuses a previewed `:dev` image that moved                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `host.layout`       | previews moving the gcb socket to a chosen host-only directory: validates the path against `--checkout` and the deployment container's bind mounts, validates permissions and parent components, and shows the comment-preserving `gcb.socket` edit without changing anything; offered when `--config` is configured                                                                                                                                                                                                                                                                                                     |
| `host.layout.apply` | applies the previewed layout: creates the directory `0700` when missing and atomically edits the YAML config while keeping comments and modes; confirmation required. It does not restart the broker or recreate containers: restart `idsh-host` to load the new config, then recreate `dsh` and `gcb` together                                                                                                                                                                                                                                                                                                          |
| `gcb.allow`         | adds or removes one allowlist entry through the staged gcb host CLI (host defaults to github.com); confirmation required                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `gcb.update`        | updates both credential-broker halves from one commit (`--gcb-host`, `--gcb-client-image`, `target`) and stages the built client under the deployment state; confirmation required                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `gcb.authorize`     | runs `gcb authorize --broker-container` on the host and streams the device-flow code into a followable job log; confirmation required. gcb-host 0.9.0+ serializes the replacement with the daemon through `user.refresh.lock`, so the sidecar needs no stop. `public: true` runs the public-read OAuth App flow with `--public` and replaces `public.refresh` under `public.refresh.lock`; the lock directory and token mount follow the same rules as `user.refresh`. Its deployment directory (`--gcb-deploy-dir` / `gcb.deployDir`) must match Compose's `GCB_DEPLOY_DIR`.                                            |
| `ops.describe`      | the table itself — names, summaries and schemas; a `{protocol}` client gets the envelope, an older one the bare table                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

`gcb.authorize` reads the token and lock from the broker's configured deployment directory
(`--gcb-deploy-dir` / `gcb.deployDir`). Compose reads `GCB_DEPLOY_DIR` from its environment or
`.env`/`COMPOSE_ENV_FILES` (environment values override `.env`), so for broker-driven Compose set
that value in the broker's environment before startup or in Compose's active environment file
without a stale inherited override; manual Compose commands still need the export in their shell.

### Operation notes

`host.layout` and `host.layout.apply` are the supported way to change the gcb socket directory
without editing the host-only YAML by hand: apply binds its edit to the preview (10 minutes, and to
the exact target and file contents) and refuses if the YAML changed or the target is inside the
checkout or overlaps a bind mount of `--container`. Apply updates the YAML config only;
restarting `idsh-host` and recreating `dsh` and `gcb` together remain explicit steps, because the
broker cannot restart itself and a GCB-only update is not a migration.

`gcb.allow` writes the configuration through gcb's own typed command — `config allow add|remove
<host> <owner/name> --config <file>` — run from the staged tree
(`node --conditions=development <deploy-dir>/app/packages/host/bin/gcb.js`). The write is gcb's
atomic replace, so the daemon reloads without a restart. `<file>` is the configuration `gcb host
status` reports for the daemon in `gcb-host.pid`. When that cannot answer, the error names which
part failed — no pid file, a pid that does not run from this deployment, a failed `host status`,
no entry for that pid (with the pids it does report), or a null configuration — rather than guessing
a path. The pid is trusted only after the same command-line/working-directory check `gcb.update` uses
before it stops that process, so a stale pid file cannot point the edit at another daemon's file.
An entry that is not exact (`owner/name`,
no glob or URL) is refused by that command. `--gcb-host` and `--gcb-checkout` are **broker startup options**, not arguments of this or any
operation: a broker started with them is the one that can stage a tree, and one started without
`--gcb-host` does not offer `gcb.allow` at all (`unknown-op`). The staged tree has to be a gcb that
has `config allow` (gcb#103) and reports the configuration from startup (`host status`, gcb 0.7.1+);
an older one answers with its own usage or with no configuration — run `gcb.update` (target `host`,
or the default both) to stage the current one.

`run` takes one declared binary — `ping`, `dig`, `traceroute`, `ip addr/route/neigh`, `ss`,
`df`, `free`, `uptime` — with one declared spelling per flag and no path yet. The argv is rebuilt
from the parsed values rather than forwarded, the lookup uses a fixed PATH rather than the broker's
inherited one, and `dryRun: true` answers the policy verdict without executing.

`container.file` runs a fixed in-container Node helper that resolves the path, refuses `/proc` and
`/sys`, opens the resolved target without following a final symlink and checks that the opened
descriptor is a regular file before reading a bounded number of bytes. One container invocation
owns the whole read, so a replacement container cannot answer between resolution and the read. A
path that the app user can write can still be redirected between the helper's resolution and its
open, so this remains a read-only inspection aid rather than a boundary against concurrent changes
by that user. The helper drops from root to the container's `PUID`/`PGID` and clears its
supplementary groups, matching `entrypoint.sh` (including `PUID=0`), so Docker's resolved
supplementary groups cannot give it more file-reading authority than the dsh process it inspects.
The broker clears `NODE_OPTIONS` in the `docker exec` environment before starting the helper, so
an inherited Node preload cannot run as root before that drop.

The deadline is enforced inside the container by GNU `timeout`; stopping the reader relies on the
container retaining `CAP_KILL` (Docker keeps it by default), so a deployment that drops `CAP_KILL`
while keeping the identity-change capabilities can leave a stalled reader behind.

`broker.update` from a checkout runs `git pull`, `pnpm install` and
`pnpm --filter @idsh/host-broker build`; under an npm prefix it installs the published package
there instead.

`deploy.versions` uses fixed probes — the broker deliberately exposes no arbitrary exec, only the
fixed `container.file` read — which is why it answers versions rather than arbitrary paths inside
the image. The sidecar probe goes
through the configured compose files (`compose ps -q <service>` then `exec <id> gcb --version`), so
it names the running broker, not the staged tree.

`deploy.build` takes the six root-surface files from `main` by default and the rest from the requested commit,
records the previous image id for `deploy.rollback` only after the dev image is tagged, and then
removes every `idsh.keep=1` image that is neither the image it produced, nor the base the dev build
starts from, nor that recorded target. If the record cannot be written, the build reports that
failure and skips the sweep so the surviving target stays available. A broker stop between tagging
`:dev` and writing the record is covered by a pending rollback journal, which the next dev build,
recreate or rollback reconciles after restart; the journal is bound to a build-attempt label on
`:dev` so an ordinary external host-side build moving the tag is not mistaken for the broker's
build; an external build that inherits this label from the previous `:dev` image can still match it;
journal read failures stop the operation, and a pending-journal removal failure during
reconciliation stops the dev build, recreate or rollback, while a completed build that cannot clear
its own pending journal reports a note and still succeeds. A base-only build does not touch this
state. One state directory belongs to one broker socket; concurrent brokers sharing it are not
supported. If reconciliation refuses because `:dev` is missing or inspection fails, inspect
the image and both rollback records before retagging or deliberately removing the pending journal.
Automatic recreate recovery in the same `deploy.main` uses the pre-build image directly.
What it could not remove, could not list in full, could not resolve, or ran out of time for is
reported and retried by the next dev build, so builds do not accumulate. The package-build worker
carries `idsh.build-worker` and `idsh.build-owner` labels and a broker-generated
`idsh-build-worker-*` name; before starting a new worker, a dev build attempts to remove orphaned
workers for the same broker owner with a bounded cleanup budget, only after verifying that name.
With `target: base` it
builds `devockr/idsh:base` instead. That build takes **no `pr`/`sha`** and answers `built
devockr/idsh:base from main <sha>`: the root surface (including `Dockerfile` and `entrypoint.sh`) is
main's either way, and the base stage reads nothing else, so attributing it to a PR head would claim
an image that does not contain that head. No compiled tree and no rollback bookkeeping — the base
stage does not run the packages. It carries the `idsh.keep=1` label so a host prune keeps it, and
the dev sweep keeps the base id explicitly, so a later `target: dev` build still has its parent.
When the requested source changes root entries, `deploy.source` reports the changed paths as
structured preview data beside its text: `previewId`, all `rootChanges`, the `devRootChanges`
(`Dockerfile.dev`, `Dockerfile.dev.dockerignore`, `tools/dev/`) and the `nonDevRootChanges`
(other context files such as `entrypoint.sh` and `Dockerfile`). The person
then chooses main's root or the source's root in the `deploy.build` confirmation, bound to that
`previewId`; both the selected root and the identity are internal build arguments, not schema
fields. Choosing the source root for a dev build builds the source's `Dockerfile` base into a
temporary tag, builds `Dockerfile.dev` from that base into `:dev`, and removes the temporary tag;
`:base` stays main's. The source root choice is available whenever any root entry changed, not
only when the dev root changed. The preview data carries `sourceRootIncludesBase: true` when that
is the mode; the plugin returns the internal `rootIncludesBase: true` acknowledgement with the
chosen source root, and the broker refuses a source-root request without it, so an older plugin's
"base image is not rebuilt" confirmation cannot silently trigger a base rebuild. A source-root dev build also requires an approving review on the
PR's current head from a repository `OWNER`, `MEMBER` or `COLLABORATOR` (bot logins and other
associations do not count); the broker verifies it through the explicit host-side `gcb` socket
(`--gcb-socket`), not through a socket inside the deployment checkout — the startup check compares
resolved paths against `--checkout` and cannot inspect bind mounts, so the operator must keep the
socket outside every dsh-writable mount — uses each reviewer's latest review, and resolves the
repository only from a validated GitHub `origin` host.
Approval replies are capped at 1 MiB and the query has a 30-second bound; the gcb action's exit
code, timeout and truncation are checked before its JSON is trusted, and a query that exceeds the
bound is reported as a timeout.
The deployment's gcb configuration must deny `pr:review` approve for the repository
(nested YAML `actions` → `pr:review` → `denyApprove`, top-level or under `hosts.<host>`) on both
the socket daemon and `gcb host`; a person route reachable from dsh could otherwise submit the
approving review this check trusts. Both processes must run a gcb build that supports the field; an
older process accepts the config but ignores it.
A `sha`-only source-root build is refused because it has no PR to approve. A missing, mismatched, or already consumed
preview identity is refused, and a source-root build is refused when the source deletes
`Dockerfile` or `Dockerfile.dev`. The preview text names the pinned source and main commits (`source <sha>; main
  <sha>`), and the structured data carries `sourceSha`/`mainSha`, so the reviewer can check the
revision before choosing. `target: base` and `deploy.main` accept only main's root. The default
replacement is exact: `git checkout --no-overlay` removes source-only additions under those
paths and restores main's files, and the root diff disables rename detection so both sides of a
renamed root entry are named. The temporary base carries the `idsh.keep=1` label, so a cleanup
failure or interrupted build is retired by the next image sweep, and the build result reports a
cleanup failure. Choosing the source root always rebuilds the temporary base from the source
`Dockerfile`, even when only dev-root inputs changed; the earlier dev-root-only path without a
base rebuild is intentionally replaced. Known limits: the broker does not verify that the final
image's startup metadata or filesystem layers derive from the selected source base, so the recipe
remains authoritative; source-root builds share the Docker builder cache with main-root builds;
and the host-ops confirmation is a person-facing guardrail rather than a broker-enforced boundary,
so direct host-broker protocol callers are trusted like the local operator (see #175). Follow-ups
are tracked in #185 and #186.
Each path list
is byte-bounded; omitted entries are counted in
the structured data and shown as `+N more` in the text. A source-root build is refused unless
the preview has changed root entries, and when the source removes `Dockerfile.dev.dockerignore`, a
changed root `.dockerignore` (or a directory/symlink at that path, which does not supply a usable
ignore file) counts as a dev input because Docker falls back to it. Control files must be regular
blobs in the source; a symlink at `Dockerfile.dev` is not a usable recipe and blocks source root.
The build snapshots that approved root surface outside the worker's writable clone immediately
after checkout, then removes any root paths the source-controlled package scripts created or
changed and restores the snapshot before Docker reads `Dockerfile`, `Dockerfile.dev`,
`entrypoint.sh`, `tools/` or the ignore files. `deploy.source` resolves root changes in a
temporary preview clone, so its `git fetch` does not write into the deployment checkout used for
builds and recovery. The preview clone only takes the checkout's `origin` URL (relative local
origin paths resolved against the checkout's physical directory; URL and absolute paths are left unchanged); transport uses the
broker environment's global Git/gcb configuration (GitHub access goes through gcb, which
normalizes SSH to HTTPS), not checkout-local transport settings. Preview Git calls clear inherited
repository and object-location variables
(`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`,
`GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_COMMON_DIR`, `GIT_NAMESPACE`) and run in the temporary
clone. Preview-fetched objects are temporary: if a pinned commit disappears from origin before
the confirmed build, the build fails to resolve it rather than drifting to another revision.

`deploy.source` runs the same resolution as the build — the log id and the source, or main alone for a
`target: base` build, where it answers `main (base build)` — and names what
would be built, including any changed root entries and the preview identity. `deploy.build` and
`deploy.main` use it as their `preview`, so the confirmation asks about the resolved source
rather than the request.

`gcb.update` fetches `--gcb-checkout` from `origin` (`git fetch --prune origin
+refs/heads/main:refs/remotes/origin/main`, so a single-branch clone still gets a fresh
`origin/main`; 60 s,
`GIT_TERMINAL_PROMPT=0`, plus `BatchMode` when none of `GIT_SSH`, `GIT_SSH_COMMAND` or
`core.sshCommand` is configured — a configured command is left to avoid prompts itself; the remote's
configuration decides ssh or HTTPS, and the proxy) and detaches at `refs/remotes/origin/main` (fully qualified, so a local branch or tag named `origin/main` cannot win; `--no-overwrite-ignore` refuses to overwrite an ignored file the target tracks). That checkout is a
build input, not a branch someone works on: one left on any other branch — including a deleted one —
still updates, where `pull --ff-only` refuses a merge ref that no longer exists. A dirty checkout is
refused before the fetch. The checkout has the same 60 s budget because a partial clone may lazily
fetch missing objects while checking out.

It then builds the client image first when `--gcb-client-image` names one (a canonical reference
equal to the broker image is refused, because the build would replace the image the service runs),
and the daemon image with the tag the compose service names. Once that image exists, a later failure
(pin, recreate, probe) restores the tag to the image the service was running when one was recorded;
a broker-build failure does not restore — the tag normally moves only when a build succeeds, but a build
that times out or is cancelled after Docker tagged the image can leave it moved: wait for the
deployment lock to clear, check the tag, and put it back on the image the service runs if it moved.
The client build has the same edge: a cancelled or timed-out one can have moved the
`--gcb-client-image` tag, so check that tag points where intended before a later `deploy.build`.
A restored tag does not replace
a container the recreate already started: a restart keeps that container's image, so running the
restored tag means checking the answer — or the broker log, after a timeout — for `the tag is back
on <id>` first: if the restore failed or was skipped, the tag still points at the new image and a
recreate will not return to the old one. When it did go back, recreate that one service with the same
`-f` files in the same order (absolute: the broker resolved them against its own working directory
when it started) and `up -d --no-deps --no-build --pull never <--gcb-service>`,
run from `--gcb-checkout`, where `gcb.update` runs compose, so a relative `COMPOSE_ENV_FILES`
resolves the same (`.env` comes from the first `-f` file's directory either way) — and with the
environment it used (the compose file needs `GCB_IMAGE`, `UID`/`GID` for the broker's user, and a
`GCB_SOCKET_DIR` set to the socket directory in the environment, with any `.env` or
`COMPOSE_ENV_FILES` value consistent, when the overlay is used). That
single-service recovery assumes the mount topology did not change: moving the socket directory still
requires recreating both `dsh` and `gcb` from the channel's Compose files. A retry rebuilds the
daemon image and replaces the tag again.
`deploy.build` reads the default `code-vaults/gcb-client:dev` tag, so a client built under another
tag has to be retagged to that default before the dev image picks it up.

With `--gcb-host` it pins the host-supervised broker (`--gcb-deploy-dir`, default
`$HOME/.broker-host`) to the commit, restarts it and waits until it has staged that commit; then it
recreates only `--gcb-service` (default `gcb`) with `--no-build --pull never --wait` and probes
`--gcb-probe-repo` with `docker exec <--container> gcb probe`. `--gcb-compose` takes one or more
files, comma-separated, so a base-plus-overlay deployment is handled. If the running `dsh` mounts a
different host directory at `/run/git-broker` than the broker service's compose config, it refuses
before building: this operation changes only the broker service, never `dsh`. Moving the socket
directory requires recreating `dsh` and `gcb` together from the channel's Compose files after
restarting `idsh-host` (dev `deploy.recreate`; production the full production project, not
`pnpm deploy:prod`), not `gcb.update`. If a full recreate fails after `gcb` moved and `dsh` was left
unchanged and healthy, the result reports the split socket directories instead of treating it as a
no-op that needs no rollback.

`target` (`both` by default, or `container`/`host`) narrows the update to one half — the recovery
path after a two-phase failure, without rebuilding the other. It still fetches the latest commit, so if
upstream moved in between, run without `target` to converge both; naming a half that is not
configured is an error. The operation is offered when `--gcb-checkout` is set and at least one half
is configured.

The answer is negotiated, not changed: the envelope goes only to a client that declares a protocol,
so updating either side alone cannot cost the other its tools — an old plugin keeps getting the bare
table it expects, and a newer one compares the protocol it receives with its own instead of letting a
mismatch surface later as an unknown argument.

What the negotiation cannot fix is staleness: the broker and the plugin have **two lifecycles** (the
plugin is baked into the image, the broker runs from the deployment's checkout). The plugin asks for
the table at load and again every minute, so a broker change reaches it within a minute without a
container recreate, while a plugin change still never reaches the broker. After a plugin change,
`deploy.recreate`; after a broker change, `broker.update` (it exits and lets its supervisor start the
new build).

`log.tail` reads a bounded window from the end of the file and drops a partial first line, so it
never returns half a row. Its `pattern` is a literal substring, not a regular expression: nothing
to escape, nothing that can backtrack.

## Bounds

- **Output** is capped at 64 KiB: a tail answer keeps its last lines and a head answer its first,
  trimmed to a line boundary inside the window (or to a character boundary when the text has none);
  a truncated answer says so.
- **Rate**: 60 requests per operation per minute by default; the refusal is `too-many-requests`.
- **Time**: 10 seconds per operation by default; a program that outlives it answers `timeout`, and
  its process group is stopped with it, so whatever it started goes too. An operation may publish a
  longer `timeoutMs` (a build takes 30 minutes by default and may be given up to 60), and the plugin
  then waits that long. A
  serialized operation that finds another deployment running answers `unavailable` — stop it or wait
  for it, then run the operation again; nothing queues. When the answer's deadline passes, the
  request's signal stops the program it started. `gcb.update` is the exception: its tag restore
  ignores the signal so the tag can go back, and the deployment lock is held until that cleanup
  settles — a timed-out update can therefore retag after its `timeout` answer, and its restore
  outcome is written to the broker's stderr (its log), since the answer has already gone. `broker.status` does
  not expose that lock; on a broker that offers `gcb.update`, probe it with a request whose `target`
  is invalid — `unavailable` means the lock is held, `bad-argument` means it was free at that moment,
  and a broker without that operation answers `unknown-op` — rather than with a real deployment
  request, and wait for the lock to free before manual recovery.
- **Buffer**: one program may write 1 MiB. Past that a tail operation keeps the last 1 MiB (the
  oldest bytes are dropped) and a head operation the first 1 MiB (the newest are), then the answer
  cap keeps the newest lines for a log and the first ones otherwise, always saying `truncated`.
- **Audit**: one JSON line per request — operation, outcome, duration, bytes, truncation, the
  arguments capped at 200 characters — written before the response. If the audit cannot be written,
  the response is an error, not a success. A build whose audit fails reports the current `:dev` or
  `:base` tag state and that the tag was left in place. The file is append-only and unbounded; rotating it is the
  host's job, with the same log rotation everything else on that machine gets. The state directory
  also holds `compose.log` and `build.log` (detached launches), `rollback` (the last build's target),
  and `build/<socket-hash>/` (build clones, keyed by the socket path and swept when this broker takes
  its socket).

## What is not here yet

`run` has its first declarations (the table above lists them) but takes no path yet: the race-safe
path guard comes with the first declaration that does. The router operations are phase‑3 work in
`ROADMAP.md`. Through the plugin, `run` is `confirm: true`, so a `dryRun: true` call still asks
before it answers the verdict.
`deploy.recreate` is the first destructive operation: it runs one fixed `docker compose` in
`--checkout` (which must hold `docker-compose.yml` and `docker-compose.dev.yml`, and
`docker-compose.broker.yml` too when the credential broker runs in a container, and `GCB_IMAGE` must name the image that file
runs. Put it in the deployment's `.env`: compose runs with the checkout as its working directory,
so that file is read for the manual command, for `pnpm deploy:prod` and for the broker's detached
recreate alike, and it moves when the pin moves. A value in the broker's own environment wins over
`.env`, so pinning it only there would let a bump in `.env` leave the broker's recreate on the
older image; without a value at all the recreate fails at interpolation, with compose's own
message in `compose.log`). The broker's recreate always merges `docker-compose.dev.yml`, so it
brings a deployment back to `:dev`: a production deployment is deployed by `pnpm deploy:prod`,
not by this operation), and the plugin asks the person before calling it. `deploy.build` records the rollback target, and `deploy.rollback`
uses the recreate path with that image; one deployment lock serializes the four. A recreate is
acknowledged first and launched detached, so the answer arrives before the container is replaced;
`<stateDir>/compose.log` records the outcome.
Before `deploy.recreate` or `deploy.rollback` is confirmed, `deploy.image` resolves the image id
and dev build provenance that action would use; the confirmation carries that preview identity,
and the broker refuses the action if `:dev` or the recorded rollback target moved before it
executes. The rollback preview reads a recoverable pending journal without writing it.

That check binds the confirmation to the image state validated at execution under the deployment
lock; it does not pin Compose to an immutable image id. A host-side build (such as `pnpm dev`)
that moves `:dev` after the check but before Compose resolves the tag is outside the broker lock,
and Compose starts whatever `:dev` names then. A missing `:dev` is shown by the recreate preview
and still allows the existing recovery path when Compose fails, with no image approved to start;
that path also follows `:dev` if a host-side build creates it. Direct protocol callers that omit
the preview identity remain part of the unauthenticated confirmation boundary tracked in #175.

## Not in the image

This is not a dsh plugin: it has no `dsh` field, and the container has no reason to see it. The
plugin that talks to it (`@idsh/host-ops`) is separate, and only that one is baked into the
profile.
