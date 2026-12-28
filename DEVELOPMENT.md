# Developing idsh

This guide is for working on idsh itself. For deploying idsh with the published images, start with
[README.md](.); for the repository's hard-won invariants, read [AGENTS.md](./AGENTS.md).

## Requirements

- Docker with BuildKit and Docker Compose **2.24.4+** (the channel overlays use `!reset`).
- Node.js **≥24** and pnpm **12.30.1**, the versions pinned in `package.json`; run
  `pnpm install --frozen-lockfile` once in the checkout.
- For the dev channel, a checkout of [git-credential-broker](https://github.com/code-vaults/git-credential-broker)
  beside this repository, or published gcb images.

## Repository layout

- `packages/` — the npm packages. Each package's `README.md` documents using it. Host halves live in
  `src/index.ts`, browser halves in `src/client.ts`; `pnpm build` compiles them to the gitignored
  `lib/`. `packages/host-broker` is a host program (`bin`), not a dsh plugin; `packages/host-ops`
  turns its operations into dsh tools.
- `tools/` — scripts that ship in the image or run in CI. `tools/dev/` is for local development
  only (`deploy-dev.ts`, `deploy-prod.ts`, `ui-probe.mts`, `check-plugin-deps.mts` and its
  `plugin-deps-fixture/`).
- `Dockerfile` — `:base` (dsh + pnpm) and the published image. `Dockerfile.dev` — `:dev`, built
  from the same `base` target, adding browser libraries and Corepack, installing the workspace's
  production dependencies at `/opt/dsh`, and baking this checkout's packages as `link:`s.
  `entrypoint.sh` is shared by both.
- `image/` — a private package whose version is the published image's version.
- `docker-compose.example.yml`, `docker-compose.broker.yml`, `docker-compose.dev.yml`,
  `docker-compose.prod.yml` — deployment template, broker overlay, and the two channel overlays.
- `README.md` — the user guide. `ROADMAP.md` — the plan and trust model. `AGENTS.md` — repository
  invariants for contributors and agents. `.changeset/` — pending release notes.

## Build and test

Run these from the checkout root:

| Command                                                                  | Purpose                                                         |
| ------------------------------------------------------------------------ | --------------------------------------------------------------- |
| `pnpm build`                                                             | Compile all packages (`lib/`); required before building images. |
| `pnpm test`                                                              | Run package tests and `tools/*.test.mts`.                       |
| `node --test --test-force-exit packages/host-broker/test/broker.spec.ts` | Run the full host-broker suite (slow).                          |
| `pnpm lint`                                                              | oxlint, eslint and `tsc` in parallel.                           |
| `pnpm fix`                                                               | Autofix oxlint and eslint findings.                             |
| `pnpm typecov`                                                           | Measure type coverage; requires a prior `pnpm build`.           |
| `pnpm format:check` / `pnpm format`                                      | Check or write oxfmt and Prettier formatting.                   |
| `pnpm docs:dev` / `pnpm docs:build`                                      | Serve or build the documentation site.                          |
| `node tools/dev/check-plugin-deps.mts`                                   | Check linked/packed plugin runtime dependency resolution.       |

`pnpm build` is incremental (`tsc -b`). If `lib/` files were deleted or a package was removed,
clear the build state first: `pnpm exec tsc -b --clean tsconfig.build.json` (or use `--force`).

## Local images and the dev channel

Before the first `pnpm dev`, provide the gcb client image: `Dockerfile.dev` copies the broker's
client from `code-vaults/gcb-client:dev` unless built with `--build-arg GCB_CLIENT_IMAGE=...`.
Build the local broker images from the sibling checkout:

```sh
(cd ../git-credential-broker && docker build --target client -t code-vaults/gcb-client:dev . \
  && docker build --target host -t code-vaults/gcb-host:dev .)
```

The host image is named by `GCB_IMAGE` (for the dev overlay,
`code-vaults/gcb-host:dev`).

Then build the two idsh images from this checkout, in order:

```sh
pnpm dev
# -> devockr/idsh:base, then devockr/idsh:dev
```

`:base` carries `entrypoint.sh` and the boot tools; `:dev` adds the browsers' libraries, Corepack,
and the profile baked from `packages/`. A change to the base stage or `entrypoint.sh` needs `:base`
rebuilt before `:dev`, which `pnpm dev` does; Dockerfile.dev also refuses a package whose `lib/`
is missing or older than its `src/`.

To build `:dev` against a published broker client instead of the local checkout, run the build
steps `pnpm dev` would run, passing the build argument:

```sh
pnpm build
docker build --target base -t devockr/idsh:base .
docker build -f Dockerfile.dev \
  --build-arg GCB_CLIENT_IMAGE=ghcr.io/code-vaults/gcb-client:<tag> \
  -t devockr/idsh:dev .
```

The dev channel's Compose overlay (`docker-compose.dev.yml`) selects `devockr/idsh:dev`, refuses to
pull, and resets the base file's `build:` stanza. Configure the deployment and broker as described
in [README.md](.) and the broker's own README, then start the dev channel:

```sh
GCB_IMAGE=code-vaults/gcb-host:dev docker compose -f docker-compose.yml \
  -f docker-compose.broker.yml -f docker-compose.dev.yml up -d --no-build
```

`pnpm deploy:dev` runs `pnpm dev` and then `tools/dev/deploy-dev.ts`; it defaults
`GCB_IMAGE=code-vaults/gcb-host:dev` only when `GCB_IMAGE` is unset (an exported value wins), and
`pnpm deploy:dev:dry` stops after resolving the config.

For a production-shaped local deployment, `pnpm deploy:prod` (`pnpm deploy:prod:dry` first) reads
the pinned `IDSH_IMAGE` and `GCB_IMAGE` from the shell or `.env`, pulls them, recreates with
`docker-compose.prod.yml`, and verifies the container runs that image and is healthy. It never
builds: the published image installs its plugins strictly, so it does not exist until they are
published. Both overlays use `!reset null` to drop the base `build:` stanza.

## UI probe

`node tools/dev/ui-probe.mts` boots a throwaway instance in an isolated `$DSH_HOME` and drives it
with a real browser, so a client plugin's runtime behaviour can be checked without touching the live
profile. It installs the plugin set the image baked — what a deployment gets — and
`--install <pnpm-spec>` adds to or replaces that, which is how a checkout or a candidate package is
probed; `--bare` starts from the shipped template alone, for narrowing down which plugin is at
fault. It needs the `:dev` image (`pnpm dev` builds it from a checkout; `docker-compose.dev.yml`
carries the browser settings it reads, which needs Compose 2.24.4+ for its `!reset` tag), and
`--no-browser` skips the browser and checks the served boot graph instead.

## Plugin dependency check

`node tools/dev/check-plugin-deps.mts` boots a throwaway `dsh web` profile with
[`plugin-deps-fixture`](tools/dev/plugin-deps-fixture/), whose `apply()` imports one direct
dependency and one with a transitive dependency, and fails unless both resolve and write the
expected marker. The two install paths match the two images:

```sh
# :dev — the fixture is linked from /opt/dsh and resolves through the installed workspace graph.
docker run --rm --entrypoint node devockr/idsh:dev \
  /opt/dsh/tools/dev/check-plugin-deps.mts --mode link

# Published image — the fixture is packed and its declared dependencies are installed into the
# throwaway profile from the registry, the path a released plugin takes.
docker run --rm --entrypoint node -v "$PWD:/checkout" devockr/idsh \
  /checkout/tools/dev/check-plugin-deps.mts --mode pack
```

`--mode link` is the default and uses `link:`; `--mode pack` packs the fixture to a tarball and
adds it as `file:` so pnpm resolves its `dependencies` into the probe profile. `--fixture <dir>`
points at another copy of the fixture; `--keep` leaves the probe profile and marker behind;
`PROBE_DSH` overrides the `dsh` executable and `NPM_REGISTRY` is passed to pnpm/npm when set. In
`:dev`, `Dockerfile.dev` installs the workspace's production graph at `/opt/dsh` with
`auto-install-peers=false` and `shamefully-hoist=true`, so linked plugins and a built checkout
mounted over `/opt/dsh/packages` without its own `node_modules` both resolve their runtime
dependencies without shadowing dsh's `@deepseek-ai/*` peers.

## Documentation site

`pnpm docs:dev` serves `README.md`, `DEVELOPMENT.md`, `ROADMAP.md`, `CHANGELOG.md`, each package's
`README.md` and `CHANGELOG.md`, and the image's changelog. `pnpm docs:build` writes a static copy to
`dist/`. The Markdown files are the source — there is nothing to keep in sync.

## Releasing and CI

Changes under `packages/` are released with [changesets](.changeset/README.md). A pull request that
changes a package's behavior or published code carries a changeset (`pnpm changeset`);
documentation-only updates such as a package README do not need one. Merging it to `main` lets the
[`Release`](.github/workflows/release.yml) workflow collect pending changesets into one "Version
Packages" pull request. Merging **that** runs `pnpm release` (`changeset publish`), which runs each
package's `prepack` — so the tarball carries a fresh `lib/` — and publishes the bumped packages to
npm. A package's `version` field is an output of this flow, not something to edit by hand.

`pnpm run version` also runs `tools/sync-image-pins.mts`, so the version pull request bumps the
`dsh plugin …` lines in `Dockerfile` to the versions being released. The image has its own version
in [`image/`](image/), a private package; a release that changes what the image bakes bumps it in
one of its changesets, and `tools/check-image-changesets.mts` enforces this in CI. When the image
version moves, the release workflow builds and pushes the final stage of `Dockerfile` to
`ghcr.io/devockr/idsh` and `docker.io/devockr/idsh` as `:latest`, `:sha-<commit>` and
`:<version>`, for `linux/amd64` and `linux/arm64`. The `unknown/unknown` rows on the package page
are the build's provenance and SBOM attestations, not a broken build. GHCR creates new packages
private, inheriting the repository's permissions rather than its visibility: either flip the
package to public once or pull it with a token.

`pnpm lint`, `pnpm test` and `pnpm typecov` run in CI. Every workflow action is pinned to a full
commit SHA with its release tag in a trailing comment; `autofix.yml` runs formatting and autofixable
lint on pull requests, and `pkg-pr-new.yml` publishes a preview of changed packages through
`pnpm dlx`.
