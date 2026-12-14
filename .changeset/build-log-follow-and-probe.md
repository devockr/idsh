---
"@idsh/host-broker": patch
"@idsh/host-ops": patch
"@idsh/image": patch
---

Follow a job's log, say how long a build may take, and name the log yourself

A release that makes the diagnostics a deployment was missing, found while deploying dsh 0.3.0.

**The health probe sends a trusted `Host`.** dsh answers a host outside `DSH_TRUSTED_HOSTS` with 403,
which the probe's 200/401/3xx check read as unhealthy — a serving container rolled back. The example
sends the first trusted authority.

**A build's log is followed, and a missing mount is reported.** `docker-compose.example.yml` mounts
the broker's state directory at `/run/idsh-host-state`, which `host-ops` reads to follow a build;
without it every read is empty and the job looks like it is doing nothing. A missing — or unreadable —
mount is now named when the job starts.

**The bound is the caller's, within a ceiling.** `deploy.build` and `deploy.main` take `timeoutMs`
(60 s to 60 min, default 30 min) and their request bound is the ceiling, so a larger value reaches the
build. A cold `:dev` needs it: with the base stage rebuilt the apt layer misses, and `dpkg` unpacking
the browser libraries alone runs 12-15 minutes on four cores while the mirror answers in seconds. A
build stopped by its bound says so, and a subprocess's own timeout keeps its own error.

**`gcb.update` writes a log, and `--log` names it.** An update built images with nowhere to stream to,
and `host-ops` replaced the caller's log id with the tool call's — the one name the client could look
up afterwards was the one discarded.
