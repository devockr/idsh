# @idsh/privileged-ui

## Read this first

dsh decides, once, whether the page talking to it is the operator's own machine:

```js
// @deepseek-ai/dsh-client-connection, browser half
ctx.provide('connection', { isLoopback: transport?.ownsHost === true
                                       || pageLocation === undefined
                                       || isLoopbackHostname(pageLocation.hostname), … })
```

That single boolean carries the privileged surface, and upstream is explicit that a
_served_ page must not be able to claim it: _"Only a shell that assembles its own
transport can set this; served pages never carry the global at all."_ A page reached
over the LAN or the internet is therefore **not** loopback, and loses:

| Consumer                                      | When `isLoopback` is false                                                 |
| --------------------------------------------- | -------------------------------------------------------------------------- |
| `@deepseek-ai/dsh-client-ui-settings`         | settings persistence falls back to `"memory"` — changes are lost on reload |
| `@deepseek-ai/dsh-client-ui-settings-general` | the document controller behind the Models/settings page is not built       |
| `@deepseek-ai/dsh-cordis-client-runner`       | reads the same flag                                                        |

**This package flips that flag at runtime, in the browser. It is an exception to a
deliberate boundary, not a feature of dsh.** Install it only where you would
otherwise have patched dsh's own JavaScript — that is, on a single-tenant,
self-hosted deployment you control, behind whatever network control you already
rely on. It is not a substitute for authentication.

It grants the flag only to a page this deployment actually serves: loopback, the listener's own
bind address, or an authority named by `--trusted-host` / `DSH_TRUSTED_HOSTS` — the same set
dsh's own `/api` fence accepts. A page reached by a name nobody declared keeps the privileged
surface off, and `document.body.dataset.idshPrivileged` reads
`SELF-CHECK-FAILED origin-not-declared:<host>` instead of a granted state.

## What it does

- Browser half (`lib/client.js`): on activation it asserts that
  `ctx.connection.isLoopback` is a writable boolean, sets it to `true`, and reports
  the result — including what the gateway's `$host` facts already captured — as
  `document.body.dataset.idshPrivileged` and one console line. If the property is
  missing or not writable it reports `SELF-CHECK-FAILED …` instead of failing
  silently. If the flip works but a live gateway had already copied `false` into its
  `$host` facts, those facts are written back to `true` and the marker still reports
  `SELF-CHECK-FAILED … host:false` — the repair is best effort, the report is not. On
  disposal it restores the original value, and the original facts when it wrote them.
- Host half (`lib/index.js`): answers `GET /idsh/trusted` with the verdict dsh's own
  API fence gives the caller (`isTrustedRequest` on dsh 0.3+, `requestRejection` before),
  and answers `POST /idsh/account/callback` by replaying a pasted sign-in callback into
  dsh's own web server (see the next section).

The image this package was extracted from did the same thing at build time by
patching dsh's installed files (`isLoopbackHostname` was made to return `true`
unconditionally, and the document controller was disabled separately). Moving it
here means: no patched JavaScript in the image, installable and removable per
profile, and the exception is visible in one file instead of a build step.

## DeepSeek account sign-in behind a reverse proxy

dsh's DeepSeek account sign-in is a browser flow whose callback must be an
`http://localhost:<port>` (or `127.0.0.1` / `[::1]`) origin: dsh refuses any other
`callbackOrigin`, and the Platform's `auth_init` refuses the same set. A page served over a
reverse proxy therefore cannot sign in — the click fails before the authorization page
opens.

This package makes the built-in sign-in button work anyway, from a laptop or a phone,
without an SSH tunnel:

1. The browser half replaces the page's own origin with `http://localhost:15081` when the
   account client calls `startSignIn`, so the authorization page opens as usual.
2. After the platform login the browser is redirected to that loopback address, which
   cannot load on the device — the full address is in the address bar.
3. While the attempt is waiting, a small panel appears inside the open sign-in dialog — only for
   an attempt this tab has started or joined, since the host attempt is shared and another
   client's waiting attempt must not put the panel on a page that has no dialog open. Paste that
   address into it. The form lives inside the dialog so the modal's focus scope reaches its field
   and its buttons.
4. The panel posts it to the host half, which validates the loopback `/oauth/callback`
   address and replays it into dsh's own web server with that loopback authority in the
   `Host` header. If dsh itself serves HTTPS, the replay uses TLS against the same listener
   and keeps certificate verification on (a `Host` name is the verification name; an IP
   `Host` verifies the listener address). dsh's account callback listener — a
   `webserver/request` listener before route admission on 0.3, an exact route on earlier
   lines — completes the PKCE exchange as if the browser had reached it.

`document.body.dataset.idshAccountLogin` reports `patched:http://localhost:15081` when the
accessor rewrite is in place, or `SELF-CHECK-FAILED …` when the accessor is missing, is not
writable, or the `remote.account` / `accountUi` service resolves to something unexpected. A
missing `accountUi` service or a changed snapshot shape simply leaves the panel absent without
changing the marker. A page already on a loopback origin needs no wrapper and does not get one.
The 15081 loopback port is only a redirect target: nothing listens there.

This depends on dsh internals (the `remote.account` namespace accessor, the `accountUi`
service and the account plugin's callback listener). A dsh upgrade can
invalidate it. The marker covers the accessor patch only, and the tests run against a fabricated
context and HTTP listener rather than dsh's real services, so they do not catch every such change.

## Install

```sh
dsh plugin --profile web add @idsh/privileged-ui
```

Then reload the page. Open DevTools and look for
`document.body.dataset.idshPrivileged` — it should read
`connection:false->true host:true` on a remote page. `host:false` means the gateway
captured the flag before this package activated: the facts are written back to `true`
so the rows that read `$host` (`ui-settings`, and the Cordis runner) still see the
change, and the marker reports `SELF-CHECK-FAILED` for it anyway, as loudly as a
property that cannot be written. A row that copied the value into its own state before
this package activated is beyond that repair, and the marker is what tells you so.

## Limits

- It depends on dsh internals (`ctx.connection.isLoopback` being a writable property
  of a plain object). The self-check turns that into a visible failure rather than a
  silent no-op, but a dsh upgrade can still invalidate the approach.
- Persistence mode is chosen when the consuming plugin activates. If that happens
  before this package, the flag is flipped too late: a live gateway then reports
  `host:false`, the facts are written back to `true` on a best-effort basis — undone
  on disposal, so a dropped package does not leave the pages privileged — and the
  marker is `SELF-CHECK-FAILED`. A consumer that copied the value into its own state
  before this package activated is beyond any repair, and the marker is what says so;
  a profile with no gateway at all reports `host:undefined` and is not judged.
