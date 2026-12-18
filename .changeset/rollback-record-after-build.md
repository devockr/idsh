---
"@idsh/host-broker": patch
---

Write the explicit rollback target only after a dev build has tagged `:dev`, atomically via a temporary file, and report a write failure as a build note; failed or interrupted builds leave the previous target intact.
