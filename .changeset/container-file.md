---
"@idsh/host-broker": patch
---

Add `container.file`, a read-only operation that reads one file inside the deployment container
with the same identity dsh runs as (PUID/PGID, supplementary groups cleared, including root when
PUID=0), with no shell or arbitrary exec, clearing inherited `NODE_OPTIONS` before the root helper
starts. It accepts only an
absolute path, resolves and reads it in one fixed in-container helper, refuses process- and
kernel-state targets and non-regular files, enforces the read deadline in the container,
preserves a UTF-8 byte-order mark, and bounds the output, validating the returned UTF-8 prefix and
reporting truncation when bytes exceed the cap.
