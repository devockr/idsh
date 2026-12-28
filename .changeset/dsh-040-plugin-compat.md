---
"@idsh/forge-gcb": patch
"@idsh/host-ops": patch
"@idsh/image": patch
"@idsh/mobile": patch
"@idsh/privileged-ui": patch
---

Accept the dsh 0.4.0 line in the plugins' peer ranges

`@deepseek-ai/dsh@0.4.0-rc.1` — the line the image is moving to — fell outside every declared range, so
the image would have refused to install its own plugins. Each `@deepseek-ai/dsh-*` peer gets the
0.4.0 clause the convention asks for, and `@idsh/forge-gcb` moves to the grouped `ForgeProvider`
contract that line introduced: its status, actions and code members now live under `status`,
`actions` and `code`, and `findByHead` returns a typed failure instead of rejecting. The
experimental forge package is not kept compatible with its 0.3 shape, so `@idsh/forge-gcb` requires
the 0.4.0 line. The image is bumped in the same changeset because it bakes the versions that carry
them.
