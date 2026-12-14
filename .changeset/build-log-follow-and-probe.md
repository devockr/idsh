---
"@idsh/host-broker": patch
"@idsh/host-ops": patch
"@idsh/image": patch
---

Let a build say how long it may take, name its own log, and fail as itself

The three things #154 asked for after the silence was fixed.

**The bound is the caller's, within a ceiling.** `deploy.build` and `deploy.main` take `timeoutMs`
(60 s to 60 min, default 30 min), and the operations' own request bound is the ceiling, so a larger
bound actually reaches the build. A cold `:dev` needs this: with the base stage rebuilt the apt layer
misses, and `dpkg` unpacking the browser libraries alone runs 12-15 minutes on four cores — the mirror
answers in seconds, which is what made fifteen minutes look generous.

**A build stopped by its bound is told apart from one that failed.** It reports
`the build was stopped at its 1800 s bound; raise timeoutMs (max 3600 s)` instead of a generic
timeout, because the two want different answers: a bigger bound, or a fix.

**`gcb.update` writes one too.** It built images with nowhere to stream to — the answer only carried a tail — so an update was as silent as a build was. It takes `log`, writes `build-<log>.log` and is followed like the rest.

**`--log` names the file.** `host-ops` used the tool call's id and threw the caller's away, so the log
the client asks for was never the log on disk. The caller's id wins now, and the broker still validates
it.

Together with the earlier commits: the example's probe sends a trusted `Host`, its state mount lets a
job follow the log, and a missing mount is reported when the job starts rather than twelve minutes
later.
