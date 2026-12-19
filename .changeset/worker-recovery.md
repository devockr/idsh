---
"@idsh/host-broker": patch
---

Label package-build workers with a stable broker owner derived from the state directory and socket path, and attempt to remove orphaned workers for that owner before the next dev build with a bounded cleanup budget, targeting only containers carrying both labels.
