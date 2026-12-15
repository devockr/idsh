---
"@idsh/host-broker": patch
"@idsh/host-ops": patch
"@idsh/mobile": patch
"@idsh/privileged-ui": patch
"@idsh/image": patch
---

Clear the remaining lint warnings: rename shadowed locals, return values from `.then()` handlers,
parallelise independent file reads, and turn off `no-await-in-loop` in the oxlint config because
every remaining hit is deliberate sequencing. No behaviour changes.
