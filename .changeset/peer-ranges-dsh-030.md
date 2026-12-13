---
"@idsh/host-ops": patch
"@idsh/mobile": patch
"@idsh/privileged-ui": patch
"@idsh/image": patch
---

Accept the dsh 0.3.0 line in the plugins' peer ranges

`@deepseek-ai/dsh@0.3.0-rc.1` — the line the image now pins — fell outside every declared range, so the
image would have refused to install its own plugins. Each `@deepseek-ai/dsh-*` peer gets the 0.3.0
clause the convention asks for, and the image is bumped in the same changeset because it bakes the
versions that carry them.
