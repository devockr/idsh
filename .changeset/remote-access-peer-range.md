---
"@idsh/remote-access": patch
"@idsh/image": patch
---

Correct `@idsh/remote-access`'s dsh compatibility range

The copied peer range claimed dsh 0.2.0–0.2.2, which lack the authentication registry and
webserver events the plugin uses, and left out 0.2.3 and the 0.3.0/0.4.0 alpha releases where it
compiles. The plugin now declares the lines it actually works with, from 0.2.3-alpha.1 through
0.4.1-alpha.1, with the cordis prereleases those lines require.
