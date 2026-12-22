---
"@idsh/host-broker": patch
---

Label every image a broker builds with its `idsh.build-owner` identity and scope the image sweep to that owner, keeping the build's own image by its attempt label rather than the shared `:dev` tag, so another broker's successful dev build no longer removes an active temporary source-base image or the image another broker just built on a shared daemon.
