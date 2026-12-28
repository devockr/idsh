---
"@idsh/forge-gcb": patch
"@idsh/host-ops": patch
"@idsh/image": patch
"@idsh/mobile": minor
"@idsh/privileged-ui": patch
---

Accept the dsh 0.4.0 line in the plugins' peer ranges

`@deepseek-ai/dsh@0.4.0-rc.1` — the line the image now pins — fell outside every declared range, so
the image would have refused to install its own plugins. Mobile, privileged-ui and host-ops add the
0.4.0 clause the convention asks for. The experimental forge package's contract changed too, so
`@idsh/forge-gcb` moves to the grouped `ForgeProvider` contract (`status`, `actions` and `code`),
returns a typed failure from `findByHead` instead of rejecting, and requires the 0.4.0 line instead
of keeping the old shape. The image is bumped in the same changeset because it bakes the versions
that carry them.
