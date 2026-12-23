---
"@idsh/host-broker": patch
---

Add `container.file`, a read-only operation that reads one file inside the deployment container as
the app user, with no shell or arbitrary exec. It accepts only an absolute path, resolves it in the
container and refuses process- and kernel-state targets, enforces the read deadline in the
container, and validates UTF-8 before the broker's output bound is applied.
