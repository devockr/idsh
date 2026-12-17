---
"@idsh/host-ops": minor
"@idsh/image": minor
---

Declare host-ops broker tools as execution-host-independent, and in sidecar mode refuse local-machine tools in a Session that has not selected a remote execution host, so the local confirmation path stays in the dsh host while a Session's file and shell tools can run on a separate execution host.
