---
"@idsh/host-broker": patch
---

Label every image a broker builds with its `idsh.build-owner` identity and scope the image sweep to that owner, so another broker's successful dev build no longer removes an active temporary source-base image on a shared daemon.
