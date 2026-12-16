# @idsh/forge-gcb

## 0.1.0

### Minor Changes

- [#167](https://github.com/devockr/idsh/pull/167) [`73195eb`](https://github.com/devockr/idsh/commit/73195eb4337338e9317e58b3213b60734f3ab3ab) Thanks [@JounQin](https://github.com/JounQin)! - Add `@idsh/forge-gcb`, a dsh forge provider that reads GitHub pull requests through `gcb gh` actions
  and replaces the stock gh-backed provider, so the change-request panel works without `gh` or a
  GitHub credential in the container. The published image installs the official change-request bundle
  and this provider, and pins `gcb-client@0.12.0` for the new read-only `gcb gh` actions.
