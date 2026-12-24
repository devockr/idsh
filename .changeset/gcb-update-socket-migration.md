---
"@idsh/host-broker": patch
---

Refuse a GCB-only `gcb.update` when the running `dsh` mounts a different host directory at
`/run/git-broker`; a failed full recreate now reports when `dsh` and `gcb` ended up on different
socket directories.
