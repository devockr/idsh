---
"@idsh/host-broker": patch
---

Write the explicit rollback target only after a dev build has tagged `:dev`, so a failed or interrupted build leaves the previous target intact.
