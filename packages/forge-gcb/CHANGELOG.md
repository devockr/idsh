# @idsh/forge-gcb

## 0.1.1

### Patch Changes

- [#220](https://github.com/devockr/idsh/pull/220) [`ed61276`](https://github.com/devockr/idsh/commit/ed612767a1c796e7433d724ee9e7ab760ae1b009) Thanks [@JounQin](https://github.com/JounQin)! - Accept the dsh 0.4.0 line in the plugins' peer ranges

  `@deepseek-ai/dsh@0.4.0-rc.1` — the line the image now pins — fell outside every declared range, so
  the image would have refused to install its own plugins. Mobile, privileged-ui and host-ops add the
  0.4.0 clause the convention asks for. The experimental forge package's contract changed too, so
  `@idsh/forge-gcb` moves to the grouped `ForgeProvider` contract (`status`, `actions` and `code`),
  returns a typed failure from `findByHead` instead of rejecting, and requires the 0.4.0 line instead
  of keeping the old shape. The image is bumped in the same changeset because it bakes the versions
  that carry them.

## 0.1.0

### Minor Changes

- [#167](https://github.com/devockr/idsh/pull/167) [`73195eb`](https://github.com/devockr/idsh/commit/73195eb4337338e9317e58b3213b60734f3ab3ab) Thanks [@JounQin](https://github.com/JounQin)! - Add `@idsh/forge-gcb`, a dsh forge provider that reads GitHub pull requests through `gcb gh` actions
  and replaces the stock gh-backed provider, so the change-request panel works without `gh` or a
  GitHub credential in the container. The published image installs the official change-request bundle
  and this provider, and pins `gcb-client@0.12.0` for the new read-only `gcb gh` actions.
