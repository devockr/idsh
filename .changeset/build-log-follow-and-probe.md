---
'@idsh/host-broker': patch
'@idsh/host-ops': patch
'@idsh/image': patch
---

Say when a build log cannot be followed, and give a cold `:dev` room to build

Two failures met while deploying dsh 0.3.0, both of which read as silence.

**The probe fails a healthy container.** dsh answers a `Host` outside `DSH_TRUSTED_HOSTS` with 403;
the health probe sent no `Host` at all, so it asked as the container's hostname, was refused, and the
200/401/3xx check marked a working deployment unhealthy. `docker-compose.example.yml` now sends
`Host: ${DSH_TRUSTED_HOSTS%%,*}`, which is the first trusted host.

**A build that cannot be followed reports nothing.** Following needs the broker's state directory
mounted at `/run/idsh-host-state`; the example carried that mount commented out, so every job ran
silent for its whole duration. The mount is on now, and when it is missing the tool says so instead
of returning a job that looks like it is doing nothing.

**`deploy.build` is no longer bounded at 15 minutes.** Measured on a four-core NAS: with the base
stage rebuilt, the `:dev` apt layer misses its cache and `dpkg` unpacking the browser libraries runs
12-15 minutes by itself — the mirror is not the slow part, the operation was killed mid
`apt-get install`. The bound is 30 minutes now. Making it per-call and reporting a bound-kill
distinctly from a build failure is the rest of #154.
