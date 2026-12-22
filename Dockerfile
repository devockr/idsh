# glibc base (not Alpine): dsh 0.2.x depends on node-addon-require-builtin, whose
# prebuilt binaries are published for linux-*-gnu only — there is no musl build,
# so Alpine fails at boot with "No usable native binding found".
FROM node:26.15.0-bookworm-slim@sha256:4a5807762790d6e489c993634938788d597859e636be4c5219f4f3690119ba2f AS base

# Create the account dsh runs as. Its uid/gid here are placeholders only: the
# real ones arrive at runtime as PUID/PGID and entrypoint.sh re-points this
# account at them before dropping privileges (the linuxserver.io convention).
# This line also supplies the account's home and skeleton files up front.
# On Alpine: busybox adduser has a different CLI — `apk add shadow` for the real
# useradd/usermod/groupadd/groupmod, and `util-linux` for setpriv/mountpoint.
RUN groupadd app && useradd -m -g app -s /bin/bash app

# bash is required by dsh's bash executor (the slim image ships dash, not bash).
# openssh-client provides the actual ssh/scp/sftp/ssh-keygen binaries — and those
# need the runtime uid to exist in /etc/passwd (see entrypoint.sh).
# git is what dsh's tools use for repo work; the slim image omits it.
# ca-certificates supplies /etc/ssl/certs/ca-certificates.crt, the trust store
# git/curl/node read for TLS. Without it `git clone https://…` dies with
# "server certificate verification failed … CAfile: none" — and node's own
# outbound HTTPS works only because it falls back to its bundled roots, so the
# gap shows up in git first. Not inherited from the base: bookworm-slim ships
# no CA bundle.
# util-linux is what entrypoint.sh relies on: setpriv (drop privileges) and
# mountpoint (never chown a bind mount). Named explicitly so a missing binary
# fails the build rather than the boot.
# curl is not needed by dsh: it is installed so `docker exec … curl` can probe
# the UI and the other services on the box from inside the container.

# Browser libraries for browser-driven checks are deliberately *not* here: they are ~14MB of
# shared libraries for a tool the deployment never runs. They live in Dockerfile.dev, which is
# built from this file's `base` target and tagged separately (see "Images" in AGENTS.md):
#   docker build --target base -t devockr/idsh:base .
#   docker build -f Dockerfile.dev -t devockr/idsh:dev .
# Named caches, like npm_cache: the archives and lists persist across builds, and a cache mount
# is not part of the layer — which is why the cleanup that used to follow is gone instead of
# moved: it would empty the cache on every build.
# The mirror is the same one Dockerfile.dev defaults to, for the same measured reason: the
# default measured 11.6KB/s here against 874KB/s for the mirror. Override with
# `--build-arg APT_MIRROR=…`; both the deb822 and the classic source layout are handled.
ARG APT_MIRROR=mirrors.aliyun.com
RUN --mount=type=cache,id=apt_cache,target=/var/cache/apt,sharing=locked \
  --mount=type=cache,id=apt_lists,target=/var/lib/apt/lists,sharing=locked \
  for f in /etc/apt/sources.list /etc/apt/sources.list.d/debian.sources; do \
      if [ -f "$f" ]; then sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" "$f"; fi; \
    done \
   && rm -f /etc/apt/apt.conf.d/docker-clean \
   && echo 'Binary::apt::APT::Keep-Downloaded-Packages "true";' > /etc/apt/apt.conf.d/keep-cache \
   && apt-get update && apt-get install -y --no-install-recommends \
  bash ca-certificates curl git openssh-client util-linux


# Install the CLI globally (as root, so it can write to the global prefix).
# The web profile's HMR service requires Node's --expose-internals flag, which
# Node refuses to accept via NODE_OPTIONS, so it is passed in entrypoint.sh.
# The cache mount persists npm's package cache (named "npm_cache") across builds.
# Every version here is pinned instead of floating so the build is reproducible; the
# regex custom manager in renovate.json keeps them up to date (npm's own manager
# does not read RUN lines).
# pnpm is in the same install because the plugin manager drives it and has no npm
# fallback, and because it must resolve from the image's PATH: the in-app installer
# spawns it with a scrubbed environment, so a user-prefix install is invisible.
# The mirror is an argument, and an ARG is scoped to the stage that declares it. Without this
# declaration the RUN below expands it to nothing — which silently sent this install to the default
# registry instead of the mirror, and is why a base build here was slow.
ARG NPM_REGISTRY=https://registry.npmmirror.com/

RUN --mount=type=cache,id=npm_cache,target=/root/.npm \
  npm install -g --registry="$NPM_REGISTRY" @deepseek-ai/dsh@0.3.0-rc.3 pnpm@12.29.0

# This image used to patch dsh's installed JavaScript here: the loopback gate the
# settings page hides behind, the touch CSS, the home-screen icon, and the composer's
# Enter key. All of that lives in packages/ now, published separately, so the runtime in here is an
# untouched dsh, and entrypoint.sh only hands a fresh deployment the profile baked at the end of
# this file.

COPY --chmod=755 entrypoint.sh /entrypoint.sh
# Only the tools the entrypoint runs, not the whole directory: `COPY tools/` made every helper
# — the probe, the deploy tool, the checks — part of this stage, so adding one invalidated the npm
# install above and the browser libraries the dev image adds on top of it. Everything else under
# tools/ belongs to the dev image, which copies the directory itself.
COPY --chmod=755 tools/sync-companions.mts /opt/dsh/tools/sync-companions.mts
COPY --chmod=755 tools/atomic-replace.mts /opt/dsh/tools/atomic-replace.mts
COPY --chmod=755 tools/yaml-default.mts /opt/dsh/tools/yaml-default.mts

# Deliberately no USER here: the container starts as root so entrypoint.sh can
# re-point `app` to PUID/PGID and fix ownership, then it drops to that uid with
# setpriv before exec'ing dsh. This is what makes the image reusable by anyone —
# no uid is baked in.
#   docker exec ... -> root; use `docker exec -u app ...` for a shell as app.
# Do not cap_drop ALL: switching uid needs CAP_SETUID/CAP_SETGID.

WORKDIR /app

EXPOSE 3080

ENTRYPOINT ["/entrypoint.sh"]

# The published image: this base plus the profile it bakes — dsh's own `web` template and the
# packages this repository publishes, installed by name from the registry, exactly as `dsh plugin
# add` would. Strict on purpose: a release that cannot ship its own plugins is not a release.
# Dockerfile.dev bakes the same profile from packages/ instead; the closing test pins the path
# entrypoint.sh copies from, and renovate.json reads the version off that line.
FROM base

# An ARG declared in the base stage is out of scope here, so the registry has to be declared again.
ARG NPM_REGISTRY=https://registry.npmmirror.com/

# The broker's client is installed here, in the published image only, not in `base`: `base` is the
# parent of the dev image, and a bump of this pin would otherwise invalidate every layer above it —
# the dev image's apt install, ten minutes of it — for a change dev never uses. Dockerfile.dev
# copies the client from the broker's own dev image instead.
RUN --mount=type=cache,id=npm_cache,target=/root/.npm \
  npm install -g --registry="$NPM_REGISTRY" gcb-client@0.12.0

# The official change-request bundle ships with dsh as an optional bundle; listing it in the profile
# is enough to load it, with no separate install or version pin. It is enabled first so @idsh/forge-gcb
# can follow it and replace its stock forge-github row.
RUN mkdir -p /opt/dsh/home \
  && export HOME=/opt/dsh/home \
  && printf 'registry=%s\n' "$NPM_REGISTRY" > "$HOME/.npmrc" \
  && dsh web --dump-config > /dev/null \
  && node -e 'const fs=require("node:fs");const p=process.env.HOME+"/.dsh/profiles/web/package.json";const m=JSON.parse(fs.readFileSync(p,"utf8"));const b="@deepseek-ai/dsh-experimental-forge-bundle";if(!m.dsh.profile.bundles.includes(b))m.dsh.profile.bundles.push(b);fs.writeFileSync(p,JSON.stringify(m,null,2)+"\n")' \
  && dsh plugin --profile web add @idsh/mobile@0.0.6 \
  && dsh plugin --profile web add @idsh/privileged-ui@0.1.1 \
  && dsh plugin --profile web add @idsh/remote-access@0.0.2 \
  && dsh plugin --profile web add @idsh/host-ops@0.4.4 \
  && dsh plugin --profile web add @idsh/forge-gcb@0.1.0 \
  && test -f /opt/dsh/home/.dsh/profiles/web/package.json
