# @idsh/forge-gcb

A dsh forge provider that reads GitHub pull requests through the gcb broker socket instead of a
`gh` process in the container. It serves the `github` forge family so the official change-request
panel can show status, checks, readiness and diffs without a GitHub credential in the container.

The plugin replaces the stock `gh`-backed provider: its bundle patch disables the
`@deepseek-ai/dsh-experimental-forge-github` row and inserts `@idsh/forge-gcb` into the `forge`
registry. The official forge registry, forge-session and panel UI stay in use. This layer must come
after the official forge bundle layer, which inserts `forge-github`; the image bakes the forge bundle
before the idsh packages. An existing profile that enables the forge bundle later keeps the old
order, so move `@deepseek-ai/dsh-experimental-forge-bundle` before `@idsh/forge-gcb` in
`dsh.profile.bundles` and restart (hot reload does not re-resolve bundles).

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
optional host gh account login (the same selection as `gcb --as-user <login>`); absent means the
broker's configured default identity. `timeoutMs`, `maxOutputBytes`, `snapshotBatchSize` and
`briefBatchSize` default to 30 seconds, 8 MiB, 8 and 25.

## Shape

Each provider read maps to one typed `gcb forge <operation> --input -` call with a JSON request on
stdin and a JSON envelope on stdout. gcb owns the fixed GraphQL/REST templates, the repository
allowlist, the host account and its audit; this plugin never sends a query or endpoint from the
container. The first cut is read-only: `readiness`, `findByHead`, `fetchBriefs`, `fetch`,
`fetchChecks`, `diff` and `fileText`. `markReady` and `merge` report a typed failure and
review/comment writes are omitted until the gcb-side policy for writes is decided.

The provider's shapes match DSH's `ForgeProvider`: briefs and snapshots pass through the JSON fields
gcb returns, failures use DSH's `ForgeFailure.code` values, and a missing `gcb`, an unconfigured
host or a malformed answer maps to a typed failure rather than throwing except where the DSH
contract requires `findByHead` to throw.
