---
"@idsh/host-broker": patch
---

Label every image a broker builds with its `idsh.build-owner` identity and scope the image sweep to that owner, keeping both the build's own image by its attempt label and the image currently at `:dev`, so another broker's successful dev build no longer removes an active temporary source-base image, the image another broker just built, or its selected rollback image on a shared daemon.
