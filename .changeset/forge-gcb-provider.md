---
"@idsh/forge-gcb": minor
"@idsh/image": minor
---

Add `@idsh/forge-gcb`, a dsh forge provider that reads GitHub pull requests through `gcb gh` actions
and replaces the stock gh-backed provider, so the change-request panel works without `gh` or a
GitHub credential in the container. The published image installs the official change-request bundle
and this provider, and pins `gcb-client@0.12.0` for the new read-only `gcb gh` actions.
