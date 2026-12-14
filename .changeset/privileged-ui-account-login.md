---
"@idsh/privileged-ui": minor
"@idsh/image": minor
---

Let the DeepSeek account sign-in finish from a reverse-proxied page

dsh's account callback must be a loopback http origin and the Platform refuses the same set, so a
page served over a reverse proxy could not sign in at all. The plugin now rewrites the callback
origin to a loopback one, shows a paste panel while the attempt waits, and replays the pasted
callback through the Host web server, where dsh's own callback listener completes it. It works on
a laptop and a phone without an SSH tunnel.
