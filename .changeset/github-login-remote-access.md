---
"@idsh/remote-access": minor
"@idsh/host-broker": minor
"@idsh/image": minor
---

`@idsh/remote-access` gates browser sessions behind a GitHub login admitted through dsh's
authentication registry, using the host broker's new `webAuth` operations and host-owned
`webAuth.github` configuration (`clientId`, `clientSecret`/`clientSecretPath`, and `allowedUsers`)
so the OAuth app secret and allowlist stay off the dsh container. The login callback URL is derived
from dsh's advertised public URL (including any mount prefix) rather than configured on the host.
