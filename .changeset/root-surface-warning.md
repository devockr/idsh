---
"@idsh/host-broker": minor
"@idsh/host-ops": minor
"@idsh/image": minor
---

Report root-surface changes when the requested source differs from `main` on those files: the `deploy.source` preview carries them as bounded structured data with a preview identity, pinned source/main commits, and omitted counts, and the `deploy.build` confirmation lets the person choose main's root or the PR source's root for that dev preview while base/published builds keep main's. Distinguish dev root files from other root files in the source context, surface a truncated preview and restate the other-root warning from structured data, bind the root choice to the preview identity, reject symlinked control files and missing `Dockerfile.dev`, make the default replacement exact, and report both sides of root-file renames.
