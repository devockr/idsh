---
"@idsh/host-broker": patch
---

Require source-root approval checks to use an explicit host-side gcb socket (`--gcb-socket`), resolving it fail-closed and connecting through the canonical path; when `--checkout` is configured, refuse a path inside it at startup, keep the socket outside every dsh-writable mount (the check cannot inspect bind mounts), and fail source-root builds closed when the option is absent. The containerized broker now puts its socket in a host-only directory (`GCB_SOCKET_DIR`, default `~/.local/state/idsh-host/gcb-socket`) that `gcb` mounts read-write and `dsh` mounts read-only, so recreate and rollback keep the protected socket. Broker-driven Compose calls derive `GCB_SOCKET_DIR` from `--gcb-socket`; moving that directory requires restarting the host broker and recreating the whole deployment (`deploy.recreate`), because a GCB-only `gcb.update` never changes `dsh`'s mounts.
