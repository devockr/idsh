---
"@idsh/host-broker": patch
---

Require source-root approval checks to use an explicit host-side gcb socket (`--gcb-socket`), resolving it fail-closed and connecting through the canonical path; when `--checkout` is configured, refuse a path inside it at startup, keep the socket outside every dsh-writable mount (the check cannot inspect bind mounts), and fail source-root builds closed when the option is absent.
