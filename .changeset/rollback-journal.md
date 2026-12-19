---
"@idsh/host-broker": patch
---

Journal pending rollback targets before a dev build and reconcile them on the next dev build, recreate or rollback after restart, closing the crash window between tagging `:dev` and writing the final rollback record; bind the journal to a build-attempt label and stop operations on journal read/removal failures. One state directory belongs to one broker socket.
