# @idsh/forge-gcb

A dsh forge provider that reads GitHub pull requests through the gcb broker socket instead of a
`gh` process in the container. It serves the `github` forge family so the official change-request
panel can show status, checks, readiness and diffs without a GitHub credential in the container.

It requires gcb client and host releases with the read-only `gcb gh` actions (`pr inspect`,
`repo compare`, `repo file` and `auth status`): the published image pins `gcb-client@0.12.0`, and
the broker host must be `gcb-host` 0.12.0 or newer. Host `gh` 2.103.0 or newer is required for the
non-refreshing `auth status` check.

The plugin replaces the stock `gh`-backed provider: its bundle patch disables the
`@deepseek-ai/dsh-experimental-forge-github` row and inserts `@idsh/forge-gcb` into the `forge`
registry. The official forge registry, forge-session and panel UI stay in use. This layer must come
after the official forge bundle layer, which inserts `forge-github`; the image enables the forge bundle
in its baked profile before the idsh packages. dsh ships the official forge bundle as an optional
bundle, so listing it in `dsh.profile.bundles` is enough — no separate profile dependency is needed.
An existing profile that does not list the official forge bundle must add
`@deepseek-ai/dsh-experimental-forge-bundle` before `@idsh/forge-gcb`; one that lists it after
`@idsh/forge-gcb` must move it before. Restart afterwards (hot reload does not re-resolve bundles).

Provider selection lives in the persistent DSH profile, so rolling the image back does not restore
the previous selection by itself: remove `@idsh/forge-gcb` from `dsh.profile.bundles` (the official
forge bundle then supplies the stock `forge-github` row) and restart DSH. On dev images a retained
link may also point at a removed checkout.

`readiness` checks the gcb broker's credential, not a `gh` login inside the container. When gcb
reports no authorized credential it returns `unauthenticated` without a sign-in command; authorize
or select the host account on the gcb side. The message names the host (and configured account)
rather than repeating `gh`'s login instruction; the container has neither `gh` nor a token to sign
in with.

## Configure

```yaml
- id: forge-gcb
  name: '@idsh/forge-gcb'
  config:
    gcbCommand: gcb
    hosts: [github.com]
    account: alice
    timeoutMs: 30000
```

`gcbCommand` defaults to `gcb` and the socket comes from the container's `GIT_BROKER_SOCKET`
environment, just like any other gcb call. `hosts` defaults to `github.com`. `account` is an
optional host gh account login, passed as `gcb gh --as-user=<login>`; absent passes bare
`--as-user`, gcb's authorized person. `timeoutMs` and `maxOutputBytes` default to 30 seconds and
8 MiB. The provider advertises one ref per polling call: each ref is a separate `gcb gh`
subprocess, and one ref per call keeps every part inside DSH's 30-second polling deadline.

## Shape

Provider reads map to catalogued `gcb gh` actions: `pr inspect` (with `--brief` for briefs and the
diff head/base check), `pr list --head` for `findByHead`, `repo compare` for a diff pinned to the
requested head commit and its base, `repo file` for `fileText` and `auth status --hostname` for
`readiness`. gcb owns the fixed queries/endpoints, the
repository allowlist, the identity and its audit; this plugin never sends a query or endpoint from
the container. The first cut is read-only; `markReady` and `merge` report a typed failure and
review/comment writes are omitted until the gcb-side policy for writes is decided.

This package owns the GitHub→DSH mapping: gcb returns GitHub-native PR fields and this provider maps
them to DSH's `ChangeRequestBrief`/`ChangeRequestSnapshot`, normalizes checks, reviewers and merge
states, and turns gcb/gh errors into DSH's `ForgeFailure.code` values. A missing `gcb`, an
unconfigured host or a malformed answer maps to a typed failure rather than throwing except where
the DSH contract requires `findByHead` to throw. A `gcb gh` output marked as truncated (or with the
broker's truncation warning) becomes `too-large` rather than being passed on as a partial snapshot,
diff or file.
