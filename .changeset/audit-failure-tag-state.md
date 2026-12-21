---
"@idsh/host-broker": patch
---

When a build's audit line cannot be written, report the current `:dev`/`:base` tag state and leave the tag in place instead of leaving it silently staged; an audit close failure after a completed append no longer turns the recorded outcome into an audit failure.
