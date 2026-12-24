---
"@idsh/host-broker": patch
---

Add a comment-preserving YAML host config (`--config`) and `deployment.envFile` support, with
`host.layout` preview and `host.layout.apply` operations that validate a host-only gcb socket
directory and atomically update the config and deployment env while keeping comments and modes.
