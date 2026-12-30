# @idsh/remote-access

## Summary

Three parts that together make a dsh Web profile usable from another machine: binding a reachable
address, keeping the live connection alive, and restricting who may sign in.

1. **Bind an address another machine can reach.** The shipped `webserver` row binds
   `127.0.0.1`, so the GUI accepts connections from its own host only. Until
   **0.2.1-alpha.1** this bundle answered that by patching the row to `0.0.0.0` from a config
   layer, because the command line refused the wildcard. **From 0.2.1-alpha.2 the value is
   validated wherever it comes from** — `host` must be one concrete IP literal, and the
   wildcard is refused outright — so a config layer is no longer a way around it, and this
   bundle's `0.0.0.0` fallback can only ever fail there. See _Binding on 0.2.1-alpha.2 and
   later_ below for what to do instead.
2. **Keep the UI's live connection alive.** The Web UI talks to the Host over one
   multiplexed WebSocket (`/api/remote.mux`, owned by the Typert gateway). The Host
   pings it every `websocketHeartbeatIntervalMs` and terminates a socket that has
   missed `MAX_MISSED_HEARTBEATS` (2) pings, so the shipped default of 2000ms
   tolerates roughly 4-6 seconds of stall. On a public or reverse-proxied link that
   is a normal hiccup — a Wi-Fi roam, a GC pause, a closed laptop lid — and the
   connection dies and reconnects for no real reason. This bundle raises the
   interval to 30000ms (~60-90 seconds).

It also adds **GitHub login**: page requests are sent to `/auth/login` until a login is verified
through the host broker, and a verified login becomes an ordinary dsh Peer for API calls and
WebSocket upgrades. Emergency `?token=` access keeps working. The host broker holds the OAuth app
secret and the allowed logins; this package's only runtime dependency is `cookie`, and it has
only type-only `@deepseek-ai/*` peer dependencies for the DSH line it is built against.

## Use this package

```sh
dsh plugin --profile web add @idsh/remote-access
```

or install it from the Web UI's **Plugins** page. With HMR the profile recomposes
and the new values apply without a restart; without HMR they apply on the next
boot. The install adds the package to the profile and selects it in
`dsh.profile.bundles`.

Inside the container of this repository:

```sh
docker exec -u app -e HOME=/home/app dsh dsh plugin --profile web add @idsh/remote-access
```

That image installs this package on first boot rather than carrying an overlay of its
own, so both halves come from here.

## GitHub login

The host broker's config owns the OAuth app and the allowlist, so the secret never enters the dsh
container.

The host config is the YAML file passed to `idsh-host --config <file>`; there is no default path.
If the broker was started with flags only, create one outside every bind mount (for example
`~/.config/idsh-host/config.yml`) and add `--config <file>` to its launch command.

```yaml
# host-only host config (idsh-host --config <file>)
webAuth:
  github:
    clientId: <GitHub OAuth App client id>
    clientSecretPath: /path/on/host/to/client-secret
    allowedUsers: [JounQin]
```

The callback URL is not configured on the host: the plugin derives it from the Web app's advertised
public URL (`DSH_PUBLIC_URL` / `--public-url`, otherwise the listener origin) as
`<public URL>/auth/github/callback`, keeping any mount prefix, and passes it to `webAuth.begin`. The
GitHub OAuth App's callback URL must match that derived URL. The broker validates the supplied URL
(HTTPS, or HTTP only on loopback, no credentials, query or fragment, ending at
`/auth/github/callback`) and uses the same URL for the token exchange. `allowedUsers` is the exact
list of GitHub logins allowed to sign in, compared case-insensitively. The broker exposes
`webAuth.status` to report whether login is configured, and offers `webAuth.begin` /
`webAuth.callback` only when `webAuth.github` is set; those two run over the host socket and never
the public port. `@idsh/remote-access` reads the host-broker socket path from its own `socketPath`
config (default `/run/idsh-host/host.sock`); mount the host broker socket there, or set `socketPath`
to the path where it is mounted. `GIT_BROKER_SOCKET` configures git's credential helper and the gcb
socket; it does not configure GitHub login.

With login enabled, a browser without a session is redirected to `/auth/login`, which forwards to
GitHub and validates the one-time state and code through the broker. An account not in
`allowedUsers` is refused. Login pages, redirects and cookie paths include the advertised public
URL's pathname as a mount prefix, and cookies use `Secure` when that public URL is HTTPS. Sessions
live in memory with an absolute lifetime (default 14 days; active use neither rotates nor extends
it), so after that lifetime or a dsh restart browsers must sign in again; `/auth/logout` ends one
session and revokes its Peer.
Disabling `webAuth.github` closes the login routes and revokes existing sessions on the next status
refresh. If the broker is unreachable, login routes fail closed while API/WebSocket admission is
still handled by dsh's own token flow. The login routes are anonymous by design and are excluded
from session enforcement; `?token=` and `dsh-auth-` cookies keep working as emergency access. The
GitHub callback is handled from the `webserver/request` hook before dsh's route admission, because
GitHub's cross-site top-level redirect carries `Sec-Fetch-Site: cross-site` and dsh refuses those
requests before an anonymous WebRoute can run. A successful callback answers with a small HTML page
that navigates to the target from this origin; a redirect here would keep the landing request
cross-site and be refused with 403 until the browser reloads.

## Where this fits

Reaching a dsh host from another machine needs two things, and both of them are
configuration dsh leaves to you. This package covers both.

**The host has to be dialable.** Binding every interface is enough whenever the
host already has an address a browser can reach — a public IPv6 address with the
firewall opened, a forwarded port, a relay in front — and it is also what lets a
browser on the same network in. It is _not_ what gets you through NAT: if the host
has no dialable address, put a reverse tunnel in front instead.
[`@froststarinquire/dsh-remote-access-web`](https://github.com/wikkd/dsh-remote-access-web)
publishes one (frp-based, MIT). It is a different layer, not a replacement: a
tunnel changes how the browser reaches the host, while the heartbeat below is what
keeps the UI's socket alive across the extra hop. Two caveats if you go that way —
it targets the `0.1.0-rc.x` dsh line, and `0.2.x` refuses it as an incompatible DSH
peer range (the `--remote-auth` / `--allow-remote-privileged` surfaces its launch
contract wants are not part of the `0.2.x` web app either).

**The connection has to survive the distance.** This is the half the package was
written for: the mux is one long-lived WebSocket, and the shipped heartbeat gives it so
little slack that a Wi-Fi roam, a GC pause, a route flap or a proxy hiccup drops the UI
for no real reason. The 30-second interval came out of exactly that — a `dsh web`
deployment reached over the public internet from another city.

## A side effect worth knowing: the directory picker

`dsh-host-directory-picker-auto` resolves the directory-picking interaction once at
boot: `native` requires a **loopback-only bind**, a non-SSH launch and a servable
display session, and _anything ambiguous resolves to `browse`_. Binding every
interface therefore lands on the in-app browse dialog, which works for a remote
operator — so "Add workspace" keeps working. A loopback-bind tunnel deployment does
not get this for free and has to pin the picker explicitly.

## What it changes

|                                                  | Shipped default | With this bundle                                                                                 |
| ------------------------------------------------ | --------------- | ------------------------------------------------------------------------------------------------ |
| `webserver.host`                                 | `127.0.0.1`     | `0.0.0.0` (all interfaces), or whatever `--host`/the profile names — see the version split below |
| ping interval on the Remote mux                  | 2000ms          | 30000ms                                                                                          |
| tolerated stall before that socket is terminated | ~4-6s           | ~60-90s                                                                                          |

`webserver.port`, `compression`, `compressionLevel` and
`compressionThresholdBytes` are restated exactly as shipped, because a patch
replaces a row's whole `config`. `MAX_MISSED_HEARTBEATS` stays 2, so a link that is
genuinely gone is still detected — just later.

## Read this before you bind every interface

- **The trust fence widens with the bind.** dsh samples the network once at boot: a
  loopback bind derives no LAN addresses, while an all-interfaces bind adds _every_
  non-internal IPv4 literal to the `/api` browser-trust fence, and the LAN URL it
  prints matches that fence. Binding all interfaces therefore trusts every LAN
  address, not just yours. Adding `--trusted-host <authority>` (a hostname, a
  reverse proxy's authority) is additive and does not narrow that.
- **Put authentication in front of it** if the machine is not on a network you
  control: a reverse proxy with TLS and auth, or a VPN. The GUI's token exchange
  authenticates API calls and WebSocket streams, but the bind is what decides who
  can reach them.
- **Opt back out per run** without removing the package: `--host 127.0.0.1` and
  `--port` are still honoured, because the patch keeps the shipped `!!js`
  fallbacks (`ctx.webStartup.host ?? '0.0.0.0'`).

## Binding on 0.2.1-alpha.2 and later

The server takes exactly **one** concrete address there, and `dsh web --host <address>` is the
straightforward way to give it one — this bundle's `!!js` fallback keeps an explicit `--host`
winning, so no change to this package is needed. A profile that wants it fixed can say so in
its own patch instead:

```yaml
# <profile>/cordis.patch.yml
- id: webserver
  name: '@deepseek-ai/dsh-host-webserver'
  config:
    # One concrete address this machine already has. The wildcard is refused from
    # 0.2.1-alpha.2 on, and a loopback address here serves this host only.
    host: '192.0.2.10'
    port: !!js ctx.webStartup.port ?? 3080
```

In a container, name the container's own address, which is also what a published port forwards
to — `dsh web --host "$(hostname -i | awk '{print $1}')"`. Either way:

- **One address, so pick what you give up.** A concrete bind means nothing answers on
  `127.0.0.1:<port>` inside that machine or network namespace any more. `--host 127.0.0.1`
  remains the way to ask for the old behaviour, at the cost of remote reach.
- **Keep naming the authority.** `--trusted-host <authority>` is still what the browser-trust
  fence wants, and `--public-url <root>` is what the UI advertises — and it is required when
  the address carries an interface zone id, which no URL can express.

## Overriding it

A bundle layer sits below every user layer, so a profile that wants different
values does not have to change or remove this package:

```yaml
# <profile>/cordis.patch.yml
- id: webserver
  name: '@deepseek-ai/dsh-host-webserver'
  config:
    host: '192.0.2.10'
    port: !!js ctx.webStartup.port ?? 3080
    compression: gzip
    compressionLevel: 1
    compressionThresholdBytes: 1024
- id: typert-gateway
  name: '@deepseek-ai/dsh-api-gateway'
  config:
    websocketHeartbeatIntervalMs: 120000
```

## Trade-offs

- A socket that is truly dead is noticed later: roughly 4-6s after the last ping on the
  shipped 2000ms interval, roughly 60-90s here (2 missed pings at 30s). A reconnect after
  a real drop therefore starts later than it would on the default.
- Ping volume is unchanged in kind and negligible either way: one control frame
  per open socket per interval.
- 30000 is a deliberate middle: it absorbs the seconds-long stalls a long-distance or
  proxied path produces, while a socket that is genuinely gone is still cleaned up
  within ~90s. Lower it if you would rather fail fast, raise it for a satellite or
  heavily proxied link — the profile patch above wins over this bundle either way.

## Compatibility

The bundle addresses the config surfaces of `@deepseek-ai/dsh-host-webserver` and
`@deepseek-ai/dsh-api-gateway` as shipped in dsh `0.2.x`. Its `@deepseek-ai/*` peer dependencies
are type-only declarations of the dsh line it is built against, so nothing is pulled into the
profile; on a dsh version where an entry or its config schema changed, the loader reports
that entry's validation error rather than silently ignoring the override.
