---
"@idsh/host-broker": patch
---

Refuse a GCB-only `gcb.update` when the running `dsh` mounts a different host directory at
`/run/git-broker` or its mount cannot be read; a failed full recreate now reports when `dsh` and
`gcb` ended up on different socket directories.
