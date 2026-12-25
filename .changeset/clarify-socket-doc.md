---
"@idsh/host-broker": patch
---

Clarify the socket migration documentation: manual Compose calls must export `GCB_SOCKET_DIR` to
the target directory, exported values override `.env` and `COMPOSE_ENV_FILES`, and the effective
bind source should be checked before recreating.
