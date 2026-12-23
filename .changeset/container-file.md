---
"@idsh/host-broker": minor
---

Add `container.file`, a read-only operation that reads one file inside the deployment container as
the app user, with no shell or arbitrary exec; it accepts only an absolute path and stops at the
broker's output bound.
