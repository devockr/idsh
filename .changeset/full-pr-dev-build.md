---
"@idsh/host-broker": minor
"@idsh/host-ops": minor
---

Build a complete dev image from a PR's root surface when the person chooses the source root: build the source Dockerfile's base into a temporary tag, build `:dev` from it, and remove the temporary tag while leaving `:base` on main. The confirmation names that the source's Dockerfile/entrypoint/tools run as root in the deployed container, the broker requires an explicit `rootIncludesBase` acknowledgement so an older plugin's legacy confirmation cannot trigger a base rebuild, and only a PR with a human approval on its current head is allowed. Approval is read through the host-side gcb socket at the checkout's `.dsh/git-broker/broker.sock`, using each reviewer's latest review and the checkout's origin; the gcb action result, timeout and truncation are checked before trusting its output. The temporary base is labelled for the next image sweep, and the result reports cleanup failures.
