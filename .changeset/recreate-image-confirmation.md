---
"@idsh/host-broker": minor
---

Add `deploy.image`, the read-only preview for `deploy.recreate` and `deploy.rollback`: it reports the image id and dev build provenance labels (`idsh.source-sha`, `idsh.main-sha`, `idsh.root`), resolves a recoverable pending rollback journal without writing it, and pins the image for the confirmation. A recreate or rollback carrying that preview identity refuses to start if `:dev` or the recorded rollback target moved before execution, and passes the pinned image id to Compose through a temporary override in a private temp directory so a concurrent host build cannot change the started image.
