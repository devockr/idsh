---
"@idsh/host-broker": patch
---

When a build's audit line cannot be written, report the current `:dev`/`:base` tag state and leave the tag in place instead of leaving it silently staged; failed builds report their current tag state too, so the state survives a concurrent audit failure.
