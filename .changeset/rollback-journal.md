---
"@idsh/host-broker": patch
---

Journal pending rollback targets before a dev build and reconcile them on the next build, recreate or rollback after restart, closing the crash window between tagging `:dev` and writing the final rollback record; keep the journal per broker socket, bind it to a build-attempt label, discard it when a newer committed rollback target exists, stop operations on journal read/removal failures, and serialize rollback-record reconciliation/writes with a short cross-process lock.
