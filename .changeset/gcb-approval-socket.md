---
"@idsh/host-broker": patch
---

Require source-root approval checks to use an explicit host-side gcb socket (`--gcb-socket`) outside the deployment checkout, refusing a path inside it at startup and failing source-root builds closed when the option is absent.
