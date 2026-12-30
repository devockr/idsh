---
"@idsh/forge-gcb": patch
"@idsh/host-ops": patch
"@idsh/mobile": patch
"@idsh/privileged-ui": patch
"@idsh/remote-access": patch
"@idsh/image": patch
---

Correct the plugins' dsh peer ranges

Only untagged and rc dsh releases are supported. Remove the alpha clauses (and the cordis
prerelease clauses they required) from `@idsh/forge-gcb`, `@idsh/host-ops`, `@idsh/mobile` and
`@idsh/privileged-ui`, and declare `@idsh/remote-access`'s range from the lines it works with:
0.2.3, 0.3.0-rc.1 and 0.4.0-rc.1.
