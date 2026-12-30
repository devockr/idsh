# ROADMAP

This is the plan for letting the agent reach the machine it runs on — to diagnose the host, the
LAN and the router, and to deploy — without the credentials that make that reach possible ever
living inside the container.

Phase 1 has started: `packages/host-broker` carries the socket, the read sources (including the
fixed `container.file` read), the bounds and the audit log, `deploy.status`/`deploy.log` inspect
the deployment container,
`deploy.recreate` restarts it, `deploy.build` builds it from an origin-only source (or rebuilds
main's base image),
`deploy.main` builds and ships main in one call and `deploy.rollback` returns to the image
recorded before that build — all behind an in-tool confirmation — and `packages/host-ops`
turns that table into dsh tools. The confirmation shows what the request resolves to, not
the request: `deploy.build` and `deploy.main` name `deploy.source` as their preview, so the
question carries the branch tip and main sha before anything is built; build, main, recreate
and rollback are serialized by one deployment lock; and `broker.update` lets the broker
replace itself under a supervisor instead of a shell, while `gcb.update` does the same for
the credential broker — its checkout, the image its compose names, and only its container.
A host config in YAML (`--config`) supplies the broker options, and `host.layout` previews and
`host.layout.apply` edits the gcb socket location in that config with comments preserved,
creating the host-only directory.
`gcb.authorize` runs the broker's device flow on the host, streams the code into a followable
job log, and relies on gcb 0.9.0's `user.refresh.lock` instead of stopping the sidecar; its
`public: true` mode runs the public-read OAuth App flow and replaces `public.refresh` under the
same lock arrangement. A
build retires the labelled images it makes unnecessary — every `idsh.keep=1` image that is
neither the one it produced, nor the base it starts from, nor the recorded target — so after a
dev build's sweep at most three of them stay on disk. A sweep that could not finish says so in
the build answer — a removal that failed, a listing cut at the broker's output window, an image
this build produced that does not resolve, or a sweep that ran out of the build's time — and the
next dev build tries again.
`run` is in the table with its first declarations — ping, dig, traceroute, `ip addr/route/neigh`,
`ss`, `df`, `free`, `uptime` — each an argument table rather than code, with `dryRun` answering the
policy verdict before anything executes; the race-safe path guard the section below describes lands
with the first declaration that takes a filesystem path, and none of these does. A recreate now
watches the container it created and rolls back to the recorded image when that container is not
healthy, as the section below describes — the compose file has to declare the check, and a container
with none counts as failed. This file is the contract the implementation is judged against.

## The problem

`dsh` runs the agent in a container. Some work still needs the host: a disk that filled up, a
package that stopped, a container that will not start, a LAN address that does not answer, a
router that needs looking at. Today that is done with SSH keys kept in the state directory,
which is bind-mounted into the container.

That is worse than it looks:

- **The keys are not temporary.** They are persistent files, readable by the agent, and one of
  them may open more than one machine. Rotating does not help while the file sits in a mount.
- **A shell as the deployment's user is root by another name.** On a host where that user can
  reach the Docker daemon, anything the agent can do over SSH it could do with `docker`.
- **Approval is not a boundary.** With the approval policy set to `never` nothing is asked at
  all, and a container cannot keep a secret from the process it runs.

So the change is not how SSH is invoked. It is **where the credentials live** and **what shape
the operations take**.

## Goals

- The agent can answer "what is wrong with this host / LAN / router" and can deploy, from a
  phone as readily as from a desk.
- No **host** credential — key, token or password — is readable inside the container. The agent
  can _request_ an operation; it cannot _hold_ the means to perform it. The model's own
  credentials stay in the state directory, which is mounted, and that is a separate problem
  (see _what this does not solve_).
- Every operation is enumerated and typed. There is no shell.
- Reads are open; writes are closed by default and visible when opened.
- Every call is audited, rate-limited and can be switched off.
- A deployment that fails to start does not need a computer to recover.

**Not goals:** a root shell for the agent; approval prompts as the security boundary; merging
host diagnostics into the credential broker.

## Architecture

```
agent
  │  host(op, args)                     ← the model only sees the shape of the op table
  ▼
@idsh/host-ops (plugin, in the container)
  │  one JSON object per line
  ▼
<socket directory>/host.sock          (0660)
  │
  ▼
host broker (on the host, as the deployment's user)
  ├─ execFile(fixed argv) — rebuilt from parsed values, never forwarded
  ├─ ssh <router> <fixed op>            ← the hop is the broker's, not the container's
  └─ audit / timeout / output cap / kill the process group
```

- The broker is a **host process**, started by the host's scheduler and kept alive by it. It
  must not live in a container: it exists to use the host's binaries and the host user's
  identity, and a container would have to mount both — a larger exposure, not a smaller one.
- The socket is the only thing the container reaches. It lives in a directory of its own — not the
  state directory, which the container can write — and that directory is bound in **read-only**.
  The directory rather than the file, because a file bind pins the socket's inode: a broker restart
  would leave the container talking to a dead socket until the container restarted too, while a
  directory bind follows the new one. Read-only, so the container can connect but cannot unlink the
  socket and bind its own in its place. Connecting is not a write to the mount, so a read-only
  mount should not prevent it; phase 1 verifies that on the kernels the deployment targets before
  the mount is relied on. If one refuses, the fallback is not socket activation — the client still
  connects to that path — but a supervisor running as a different uid that owns the directory and
  hands the broker a pre-opened listener, at the cost of one small host service. Its permissions
  are the point: the directory is that uid's, in a group of the deployment user's own, mode `0750`
  — traverse and read, no write — and the socket is `0660` with the same group. Connecting needs
  write on the socket, unlinking needs write on the directory, and the deployment user is given
  only the first. Without either, a socket that is replaced costs a denial of service or a mocked
  answer to the plugin, not a privilege: the replacement and the caller share the container's uid.
- **Who may call it.** In the primary arrangement the socket and its directory are the deployment
  user's alone — `0700` directory, `0600` socket — so the only caller is that uid. The fallback
  admits that uid through a group of its own, with one member; its primary group is not used,
  because on these hosts it is often shared. Either way the broker can authenticate the peer by
  uid and by nothing finer: every process the container runs shares that uid, so the plugin cannot
  be told apart from anything else inside it. The broker therefore trusts nothing the plugin says —
  it validates, authorizes, rate-limits and audits every request on its own, recording the peer
  uid and the session the plugin names. The socket is a capability limiter, not an authenticator;
  the uid boundary — and, in the fallback, the one-member group — is what keeps every other host
  user out.
- **Credentials, configuration, audit log and build clones live outside every mount.** A
  directory beside the deployment, owned by its user, is enough: the container cannot read it,
  and rebuilding the container cannot lose it.
- The wire protocol is line-delimited JSON with a bounded line, the same shape the host-side
  credential broker already uses: one request in, one answer out, nothing pipelined.

**Why not MCP.** `dsh-mcp-client` can speak Streamable HTTP, but the token would have to live
in the container (which is the thing being removed) or a bridging process would have to sit in
front of the socket. The plugin belongs in this repository, beside the other three, and it can ask
the broker for its op list at load time, so the tool schema carries the real enumeration instead
of a model guessing at strings.

**Why not SSH with a forced command for the host.** A forced command needs a dispatcher, and a
dispatcher is a shell script doing what the broker would do — and it puts an sshd endpoint in front
of the operation. It is the right tool for the router (below), where the alternative is a shell on
the LAN's root of trust; it is the wrong tool for the host, where the socket is a file permission
instead of a network service.

## Host operations

### The finite part is the sources, not the commands

"One op per command" is the wrong shape: commands are unbounded, so the table could never be
finished. What is finite is the set of **data sources** — a property of the machine, not of the
question. The API is `source.query(...)`, not `command(args)`.

| source    | what it reads                                     | where the freedom is          |
| --------- | ------------------------------------------------- | ----------------------------- |
| `log`     | the host's logs, the kernel ring buffer, journald | unit, window, pattern, lines  |
| `proc`    | `/proc` and `/sys` state                          | which file                    |
| `service` | the package and service managers                  | name, read-only action        |
| `docker`  | `ps`, `inspect`, `logs`                           | container, tail, since        |
| `net`     | `ip`, `ss`, `ping`, `dig`, `traceroute`           | target, port, count           |
| `disk`    | `df`, scrub status, SMART                         | volume, device                |
| `router`  | the router's read-only operations (see below)     | key name, within an allowlist |

Each source knows which files it reads, how to filter, and how much output it may return. It also
knows what it must not return: `proc` exposes a fixed list of files and never a process's
environment, `docker inspect` is projected onto the fields a diagnosis needs rather than passed
through, and logs go through the same deny list. A cap bounds volume, and an audit entry assigns
blame; neither is a disclosure control.

### The long tail: `run(binary, argv)`

Sources cannot cover everything — a one-off, a tool nobody anticipated. That case goes through
`run`, which is still not a shell: an allowlisted binary and an argv rebuilt from parsed values.

- **No executors:** `sh`, `bash`, a language runtime, `awk`, `find -exec`, `xargs`, `env`,
  `setsid`, `nsenter`, `docker run`/`exec`.
- **No writers:** `rm`, `mv`, `cp`, `dd`, `tee`, `truncate`, `chmod`, `chown`, `mkdir`, `ln`,
  `tar` (`tar cf -` is exfiltration with a friendly name). The binary list is examples; the flag
  allowlist is the enforcement, because a binary kept for reading can still write through a flag —
  `find -delete` and `-fprint`, `sed -i`, `sort -o` are denied by name.
- **A race-safe path guard:** every path in the argv is resolved once and consumed through that
  resolved object, so validation and use cannot be separated. A recursive tool may only walk an
  allowed root, never `/` or a home directory, and an allowed root must itself be immutable to
  the container's uid — a root the agent can write is refused rather than guarded, because a
  writable root is one rename away from a protected path.
- Caps, a timeout, process-group kill, audit. `run({argv, dryRun: true})` answers the policy
  verdict without executing, so the agent can plan before it acts.

**Adding a binary is a declaration, not code** — a name, the flags it may take, a validator per
argument class. The table does not have to predict the future; it has to be cheap to extend.

### Three tiers

1. **Sources** — unattended, the fast path.
2. **`run`** — most of the long tail, still typed, still audited.
3. **A person** — a new binary, or a write. The agent asks; nothing pretends this is automatic.

A time-boxed shell lease is deliberately not part of this. Once it exists, the first two tiers
stop mattering.

### Why not a shell

Not fastidiousness: on a host whose user reaches the Docker daemon, an arbitrary shell is root.
A real sandbox would need a different uid, a read-only view of the host and a user namespace;
on the kernels these NAS-style deployments run, that is a project of its own. So "let the agent
run anything" has no safe version, and the tiers are the honest decomposition of it.

### GitHub login for remote access

`@idsh/remote-access` gates browser page navigation behind a GitHub login admitted through
`connection:authentication`, so HTTP pages, API calls and WebSocket upgrades share one Peer. The
host broker owns the OAuth app configuration (`webAuth.github` in the host config: `clientId`,
`clientSecret` or `clientSecretPath`, and the `allowedUsers` allowlist). The dsh
container never holds the client secret: the plugin asks the broker over the host socket for
`webAuth.status`, `webAuth.begin` and `webAuth.callback`, and the broker consumes the one-time
state and checks the GitHub login against `allowedUsers`. `webAuth.status` is always listed;
`begin` and `callback` stay hidden unless login is configured. Emergency `?token=` access and the
token plugin's `dsh-auth-` cookies are not intercepted. The callback URL is not host configuration:
the plugin derives it from dsh's advertised public URL (`DSH_PUBLIC_URL` / `--public-url`, otherwise
the listener origin), keeps any mount prefix, and passes it with `webAuth.begin`; the broker
validates it and uses the same URL for the token exchange. Without `webAuth.github`, the plugin's
login routes fail closed and dsh's token flow remains the only audience.

## Deploying through the same channel

Removing the container's SSH keys removes the only way a phone can ask for a deployment. The
channel has to carry deployment before the keys can go.

| op                                 | source                                           | purpose                                           |
| ---------------------------------- | ------------------------------------------------ | ------------------------------------------------- |
| `deploy.build({pr})`               | the PR head, on the remote, from this repository | verify an unmerged change                         |
| `deploy.build({sha})`              | the tip of a branch on the remote                | verify a pushed branch                            |
| `deploy.build({target: 'base'})`   | main's root surface                              | rebuild `:base` after a base or entrypoint change |
| `deploy.main()`                    | the main branch                                  | ship                                              |
| `deploy.recreate()`                | no build; the current image                      | profile-only changes                              |
| `deploy.rollback()`                | the previous image                               | a deploy that will not boot                       |
| `deploy.status()` / `deploy.log()` | —                                                | what is running, from a phone                     |

**Source rule: deploy only code that exists on the remote.** The container can write the
checkout, so a working-tree path would mean deploying whatever the agent has just typed. A
remote commit at least ties every deployment to a commit anyone can read afterwards. A PR head
must be reachable from a branch in the same repository; a fork's head is refused.

**Confirmation happens inside the tool call.** `deploy.build` and `deploy.main` resolve
their source first and ask a question through the user question service — the request, the
branch tip and the `main` it resolves to — and block until it is answered. The build
uses the source and `main` SHAs pinned by the preview, and the answer names the SHAs it built,
so what was approved and what ran are both on the record. The model cannot answer the question,
and it cannot deploy and then ask:
the deployment is inside the same call. Approval cannot do this job: under the `never`
policy it is rejected before anyone is asked.

**The files that run as root default to main.** The image starts as root and drops to the
deployment's uid; anything executed before that drop is root, and it can write the mounts. So
the default build takes `entrypoint.sh`, the tools it runs, both Dockerfiles and both ignore files
from main, never from the PR — `Dockerfile.dev` is included because one `RUN` in it could rewrite the
tool the entrypoint runs as root. `main` is resolved with the source before the question and both
SHAs are shown, and the build uses those pinned SHAs; a `main` that advances is not picked up
silently. Everything
else comes from the PR, including `packages/`: the dev image copies that directory whole and
links every package that declares itself a plugin, so **a new plugin needs no Dockerfile change
and can be verified before it is merged**. The workspace manifests (`package.json`,
`pnpm-workspace.yaml`, `pnpm-lock.yaml`) also come from the PR, and `Dockerfile.dev` installs their
production graph at `/opt/dsh` so linked plugins resolve their runtime dependencies. A PR that
changes any root file (`Dockerfile`,
`Dockerfile.dev`, `entrypoint.sh`, `tools/`, either ignore file) can still be verified: the
`deploy.source` preview returns the changed entries plus a preview identity, and the
`deploy.build` confirmation asks the person to choose main's root surface or the source's root
surface for that preview (Cancel leaves the host untouched). The choice is the person's, not a
model argument, and the build consumes that exact preview. Choosing the source root builds a
temporary base from the source's `Dockerfile` and then `:dev`, leaving `:base` and the rest of the
deployment untouched; the confirmation names that those root files run as root when the image
starts. A source-root dev build also requires an approving review from a repository owner, member
or collaborator on the PR's current head, verified by the broker through the host-side gcb socket
at a socket explicitly configured with `--gcb-socket`, outside the deployment checkout and every
dsh-writable mount, with host-controlled parent components (the startup check compares paths with
`--checkout` and checks ownership and permissions but cannot inspect mount permissions), using each
reviewer's latest review and the checkout's origin. The temporary base is
labelled for the next image sweep, and the build result reports
cleanup failures. Selecting the source root
always rebuilds the temporary base, replacing the previous dev-root-only path without a base
rebuild. The deployment's gcb configuration must deny `pr:review` approve for the repository
(nested YAML `actions` → `pr:review` → `denyApprove`, top-level or under `hosts.<host>`) on both
the socket daemon and `gcb host`; otherwise an agent inside dsh can submit the approving review
through a gcb person route. Both processes must run a gcb build that supports the field.
Base, published and
`deploy.main` builds always use main's root. The preview reports `sourceRootIncludesBase`; the
plugin must acknowledge it with the internal `rootIncludesBase` argument, so an older plugin's
confirmation cannot silently trigger a base rebuild. Without that choice, the preview and build
result report the ignored source root changes, so nothing is silently omitted.

**The build runs in a container, and it is a disposable one.** `pnpm install` and `pnpm build`
execute scripts from `package.json`, and a pull request can change them — so they run in a
container built from the base image this project already has, with a frozen lockfile, not on the
host. That container gets the clone and nothing else: no Docker socket, no broker socket, no SSH
agent, no host credential, no bind mount that outlives it. It keeps the network it needs to reach
the registry, and it is removed when the build ends. Nothing about it grows the deployment image:
it is a different image, and the build context's ignore file already keeps `node_modules` out.
This is not a sandbox for the deployed image — that one runs with the deployment's mounts, as the
next paragraph says.

**The compose file belongs to the host.** It sits outside every mount, carries no `build:`
section, and uses absolute bind sources — relative ones would resolve against the compose file's
own directory. This is also what closes "edit the compose file and wait for the next rebuild".

**The image is an input, not a constant.** `docker compose up -d` takes no image argument, so the
host-owned file reads it from the environment — `image: ${DSH_IMAGE:?}` — and the broker supplies
the reference it means to run. That reference is whatever the local daemon can resolve: a pulled
image is `<repo>@sha256:<manifest digest>`, but an image built on this host has no repository
digest, so it is the bare image ID, `sha256:<id>`; the `<repo>@sha256:<id>` form would send the
daemon to the registry and fail exactly when a rollback is needed. Rolling back is the same call
with the previous reference; the broker never rewrites the file. The rescue script reads the
recorded pair from the broker's state and passes the same variable, so it works when the broker
does not.

**A deployment that will not come up rolls itself back.** Nothing declares a health check today,
so the host-owned compose file has to: the image ships `curl` for this, and the probe targets the
address the entrypoint was given — `DSH_BIND_HOST` when set, otherwise the container's own
address. It must not hard-code `127.0.0.1`, which is the right probe only for a deployment that
actually handed the entrypoint loopback. Before the new image takes its place, the previous image
is recorded by ID (or by manifest digest, when it came from a registry). After `up -d` the broker
keeps the new container's id and requires that check, treating a container with **no health status
at all as failed**, not as healthy — the boot line alone proves nothing, because a container can
print it and then exit. An exit, a failed check, a missing check, or an id that changed under it
all mean rollback to the recorded image. The broker is not in the container, so it can watch the
container die and bring it back. The recreate itself is detached and delayed, because it kills the
session that asked for it; the next session asks `deploy.status`.

**The rollback target has to survive a prune, and nothing else should.** A locally built image
cannot be re-pulled, and `docker image prune -a` deletes a tagged image as readily as an untagged
one — a tag is not retention. The build labels every image it produces `idsh.keep=1`, and the
host's cleanup carries the line that makes the label matter: `docker image prune -a --filter
'label!=idsh.keep=1'`. Labels are immutable and land at build time, so that label means "built by
the broker, kept until superseded", not "this is the rollback target" — it is on every build, and
the exemption is only bounded because the broker also deletes at every dev build: it removes **every
image carrying that label** that is neither the image it just produced, nor the recorded target, nor
the base a dev build starts from. The label is how it finds what earlier deployments left behind,
not a list it keeps: each dev build retires the candidates before it, and the sweep runs before the
recreate, so a candidate whose recreate fails and rolls back stays labelled until the next dev build
retires it — failures cannot accumulate past that build. The image the build produced, the
recorded target and the current base are never removed **by the broker**, and the host's prune keeps
every image the broker built, so after a successful dev build's sweep at most three of those are on
disk; a removal that fails is reported in the build answer and retried by the next sweep. That is
the guarantee for images built here. A base-only build does not sweep (it has no dev image to
compare against), so it adds the base and leaves any earlier labelled base for the next dev build's
sweep to retire. A target recorded as `<repo>@sha256:<manifest digest>` was not built here, carries
no label, and the host's filter selects it like any other image: it does not need retention, because
that reference can be pulled again. The pre-rollback check is what makes that safe — if the target
is gone, the loud failure becomes one `docker pull`, not a rollback that starts something else. The
broker's tag on the recorded image is a name for the operator, not retention. If the host's
cleanup cannot be changed, `docker save` of a locally built target into the broker's state is the
alternative — under the same lifetime rule, one tarball, replaced when the target moves.

**One deployment at a time.** The rollback target is shared mutable state, so a single-flight lock
covers the whole transition — build, `up -d`, health wait and any rollback — and a second request
is refused rather than queued. Each deployment records its previous target by image ID, so a later
deploy cannot retag what an earlier one meant to restore.

**The last resort is the host's own management UI.** If the broker is down and the container will
not start, a pre-written rescue script — start the recorded image, `up -d`, log it — can be run
from the host's task scheduler in a phone browser. The boot task runs the same script, so a reboot
heals the common case. If the host itself is unreachable, no browser helps; that is the price of
no longer holding host credentials.

**What this does not solve.** A malicious image still runs with the deployment's uid and the
deployment's mounts, so it can read the state directory — including the model credentials — and
can write the checkout. The boundary bought here is that it cannot become root and cannot reach
the host's own credentials. A pull request that changes a client plugin also runs that plugin in
the reader's browser, which no deployment rule can prevent.

**What this changes in the repository.** The tracked files the plan moves, so the contract can be
checked against the tree:

- `docker-compose.example.yml` — `image: ${DSH_IMAGE:?}` in place of `build:`, a `healthcheck:` on
  the address above, absolute bind sources in the example.
- `packages/host-ops` — the plugin, built and released like the other three. The published image
  needs its `dsh plugin add` line and an `image/` bump; the dev image picks it up from `packages/`.
- `packages/host-broker` — the broker itself, published like the other three and installed on the
  host (`npm i -g`), never baked into the image; it needs its own changeset.

## The router

The router is a second trust domain: it is the LAN's DNS, DHCP and firewall, and its login is
root. Reads are allowed, writes are not, and nothing about it is reachable from the container
except through the broker's fixed operations.

- The broker holds the router's key; the container never sees it, and the key is not shared with
  any other machine.
- The router's `authorized_keys` carries a forced command: a dispatcher with no arguments of its
  own, one `case` branch per read-only operation, nothing that takes input. The operation name
  arrives as `SSH_ORIGINAL_COMMAND` and is matched against that exact list — the whole string, not
  a prefix, and never handed to a shell; any other word, any argument, any empty command is
  denied. (One key per operation is the alternative; one dispatcher is fewer keys and the same
  allowlist.) The key is stripped of every other channel too — `no-pty`, `no-agent-forwarding`,
  `no-X11-forwarding`, `no-port-forwarding` — because a forced command on its own leaves those
  open. There is no shell to escape into because there is no shell.
- A forced command runs when someone logs in, so no boot hook is needed, and a firmware that
  never executes a user script is not an obstacle.
- The dispatcher's location must be proven persistent, not assumed: put it beside
  `authorized_keys`, which is already known to survive, and re-check after a firmware upgrade.
- If the script is gone, the forced command runs nothing and the operation fails — closed, never
  downgraded to a shell.

## Phases

| phase | work                                                                                                                              |
| ----- | --------------------------------------------------------------------------------------------------------------------------------- |
| 1     | The broker, the socket and the plugin; two or three sources; `run` with its allowlist and path guard; rate limits; audit; deploy. |
| 2     | Move the keys out of the container, split the shared key, rotate, pin the known hosts.                                            |
| 3     | Router operations and the forced command.                                                                                         |
| 4     | Remaining sources, writes, a `doctor` command.                                                                                    |
| 5     | The remaining keys: out of the container, or behind an agent socket that cannot be read but can still sign.                       |

Phase 1 has to land before phase 2: until deployment works without SSH, removing the keys strands
the phone. Until phase 2 the **container** still holds the keys, so nothing the broker does is a
boundary yet — that is deliberate, not an oversight. The broker itself needs none of them: every
phase-1 operation is host-local, and the router hop is phase 3.

## Open questions

- Whether the deployment confirmation should also require an action outside the container — a
  label on the pull request, say — for the case where the agent is not merely confused but
  hostile. The question inside the tool call stops accidents; it does not stop a lie.
- How the broker attributes a call to a session. The plugin knows; whether that is worth
  carrying over the socket is not settled.
- How much of the wire protocol, audit format and build recipe to share with the credential
  broker. The mechanism is the same; the process, the socket, the credentials and the
  configuration should stay separate, because one acts as a person's GitHub identity and the
  other as the host's own.
