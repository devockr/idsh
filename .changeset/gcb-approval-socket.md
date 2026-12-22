---
"@idsh/host-broker": patch
---

Require source-root approval checks to use an explicit host-side gcb socket (`--gcb-socket`), fail closed when it cannot be resolved, and refuse a path inside the deployment checkout; keep the socket outside every dsh-writable mount (the check cannot inspect bind mounts) and fail source-root builds closed when the option is absent. The containerized broker now puts its socket in a host-only directory (`GCB_SOCKET_DIR`, default `~/.local/state/idsh-host/gcb-socket`) that `gcb` mounts read-write and `dsh` mounts read-only, so recreate and rollback keep the protected socket. Keep the directory dedicated to the socket (startup refuses another entry), pass `--gcb-socket`'s directory to Compose as `GCB_SOCKET_DIR`, and move the socket only by creating the new directory, restarting the host broker, and recreating `dsh` and `gcb` together from the channel's Compose files.
