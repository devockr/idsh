---
"@idsh/host-broker": patch
---

Report ignored root-surface changes in `deploy.source` and `deploy.build` results when the requested source differs from `main` on those files, and make the replacement exact by removing source-only root additions and restoring main's root files.
