---
"@idsh/host-broker": minor
"@idsh/host-ops": minor
"@idsh/image": minor
---

Report root-surface changes when the requested source differs from `main` on those files: the `deploy.source` preview carries them as structured data, and the `deploy.build` confirmation lets the person choose main's root or the PR source's root for a dev build while base/published builds keep main's. Also make the default replacement exact by removing source-only root additions, restoring main's root files, and reporting both sides of root-file renames.
