---
"@idsh/host-broker": patch
---

Add a comment-preserving YAML host config (`--config`), with `host.layout` preview and
`host.layout.apply` operations that validate a host-only gcb socket directory and atomically
update the config while keeping comments and modes. Broker-driven Compose calls use the
configured gcb socket directory for `GCB_SOCKET_DIR`.
