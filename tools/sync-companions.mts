#!/usr/bin/env node
/**
 * The companion half of entrypoint.sh, for a profile that already exists: it keeps the packages the
 * image baked in the state that image declares. A package the profile does not have, declares
 * without files, or has at a lower version is put in place as the image itself installed it — a
 * link when the image linked (that is how the dev image gives a checkout whose edits show up
 * immediately), files otherwise, always from the image, so no boot downloads anything. A package
 * the image links is always installed from that link, regardless of the version in the profile, so
 * the dev image runs the checkout it was built from. For a package the image copies from the
 * registry (the published image), one at the image's version or above is left alone: that is where
 * a pinned version or a fork lives. Nothing is ever removed, a bundle entry is only written for a
 * package that was not installed at all (so a disabled one stays disabled), files are staged and
 * swapped in so a failed copy leaves the installed package working, and the caller fixes ownership
 * afterwards.
 */
import fs from 'node:fs/promises'
import path from 'node:path'

import { atomicReplace } from './atomic-replace.mts'

interface Manifest {
  dependencies: Record<string, string>
  dsh: { profile: { bundles: string[] } }
}

interface Package {
  version?: string
  main?: string
  exports?: Record<string, unknown>
}

const exists = async (target: string): Promise<boolean> => {
  const stat = await fs.stat(target).catch(() => null)

  return stat !== null
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/** Only "there is no such file" is an empty answer; a half-written or unreadable one is not. */
const isNotFound = (error: unknown): boolean =>
  isObject(error) && (error.code === 'ENOENT' || error.code === 'ERR_MODULE_NOT_FOUND')

const importJson = async (file: string): Promise<unknown> =>
  import(file, { with: { type: 'json' } }).catch((error: unknown) => {
    if (isNotFound(error)) {
      return null
    }
    throw error
  })

const stringOf = (record: Record<string, unknown>, key: string): string | undefined => {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

const packageOf = async (dir: string): Promise<Package | undefined> => {
  // Deliberately forgiving here: a directory whose manifest cannot be read is no more usable than
  // a missing one, and the repair below replaces it the way the image installed it.
  const loaded = await importJson(path.join(dir, 'package.json')).catch(() => null)
  if (!isObject(loaded) || !isObject(loaded.default)) {
    return undefined
  }
  const entry = loaded.default
  const version = stringOf(entry, 'version')
  const main = stringOf(entry, 'main')
  const exported = isObject(entry.exports) ? entry.exports : undefined
  return {
    ...(version === undefined ? {} : { version }),
    ...(main === undefined ? {} : { main }),
    ...(exported === undefined ? {} : { exports: exported }),
  }
}

/** The live and baked profile manifests, narrowed once instead of asserted at every use. */
const manifestOf = (value: unknown): Manifest | undefined => {
  if (!isObject(value) || !isObject(value.default)) {
    return undefined
  }
  const record = value.default
  if (!isObject(record.dependencies) || !isObject(record.dsh)) {
    return undefined
  }
  const profile = record.dsh.profile
  if (!isObject(profile)) {
    return undefined
  }
  const rawBundles: unknown = profile.bundles
  if (!Array.isArray(rawBundles)) {
    return undefined
  }
  const bundles: unknown[] = rawBundles
  const dependencies: Record<string, string> = {}
  for (const [name, spec] of Object.entries(record.dependencies)) {
    if (typeof spec === 'string') {
      dependencies[name] = spec
    }
  }
  // The manifest is written back, so everything it already said is kept: only the two fields the
  // repair recomputes are replaced.
  return {
    ...record,
    dependencies,
    dsh: {
      ...record.dsh,
      profile: {
        ...profile,
        bundles: bundles.filter((bundle): bundle is string => typeof bundle === 'string'),
      },
    },
  }
}

/**
 * The files dsh itself loads: the host half (`main`, or the `.` export standing in for it) and the
 * browser half (`./client`). Nothing else is checked. An unused export subpath pointing at a file
 * the package never shipped would otherwise look like a broken package — and the repair for that
 * replaces an operator's customized copy with the image's, which is a fine thing to do for a
 * package that cannot load and a bad thing to do for one that can. A wildcard target is a pattern
 * rather than a file, so it is skipped as well — and so is a condition object this cannot read (an
 * `import`/`require` pair with no `default`, say): leaving a package alone is always safer than
 * replacing it on a guess about which target the loader would have picked.
 */
const entriesOf = (manifest: Package | undefined): string[] => {
  const pick = (value: unknown): string | undefined => {
    if (typeof value === 'string') {
      return value
    }
    return isObject(value) ? pick(value.default) : undefined
  }
  const exports = manifest?.exports ?? {}
  return [manifest?.main, pick(exports['.']), pick(exports['./client'])].filter(
    (entry): entry is string => typeof entry === 'string' && !entry.includes('*'),
  )
}

/** The numeric parts only, which is what these packages use; an unreadable one compares equal. */
const compare = (a: string | undefined, b: string | undefined) => {
  if (!a || !b) {
    return 0
  }
  const left = a.split('.').map(part => Number.parseInt(part, 10) || 0)
  const right = b.split('.').map(part => Number.parseInt(part, 10) || 0)
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) {
      return difference
    }
  }
  return 0
}

const baked = '/opt/dsh/home/.dsh/profiles/web'
const home = process.env.HOME

if (!home) {
  console.error('sync-companions: HOME is not set')
  process.exit(1)
}

const live = path.join(home, '.dsh/profiles/web')
const liveManifest = path.join(live, 'package.json')
const liveValue = await importJson(liveManifest).catch(() => {
  console.error('sync-companions: the live profile manifest cannot be read')
  process.exit(1)
})
const liveModule = manifestOf(liveValue)

if (liveValue !== null && liveModule === undefined) {
  console.error('sync-companions: the live profile manifest cannot be read')
  process.exit(1)
}

if (liveModule) {
  const bakedManifest = manifestOf(
    await importJson(path.join(baked, 'package.json')).catch(() => {
      console.error('sync-companions: the baked profile manifest cannot be read')
      process.exit(1)
    }),
  )

  if (bakedManifest === undefined) {
    console.error('sync-companions: the baked profile manifest cannot be read')
    process.exit(1)
  }

  const manifest = liveModule
  const { dependencies } = manifest
  const { bundles } = manifest.dsh.profile
  const wasInstalled = new Set(Object.keys(dependencies))
  let changed = false

  for (const [name, spec] of Object.entries(bakedManifest.dependencies)) {
    const target = path.join(live, 'node_modules', name)
    const present = await exists(target)
    const installedManifest = present ? await packageOf(target) : undefined
    const installed = installedManifest?.version
    const wantedManifest = await packageOf(path.join(baked, 'node_modules', name))

    const wanted = wantedManifest?.version
    // A directory dsh cannot read a manifest from is no more usable than a missing one — and the
    // version comparison alone would call it equal and leave it there.
    const entries = await Promise.all(
      entriesOf(installedManifest).map(async entry =>
        (await exists(path.resolve(target, entry))) ? undefined : entry,
      ),
    )
    const absent = entries.filter(entry => entry !== undefined)
    // A manifest whose own entry files are absent compiles to nothing dsh can load — which is what
    // a checkout mounted over the packages directory looks like before its build has run.
    const unusable =
      !present || (installed === undefined && wanted !== undefined) || absent.length > 0

    // The dev image's links always win: its checkout is the source of truth, and a registry package
    // left at the same version must not mask it. A copied package keeps the version rule so a pin or
    // a fork survives; `file:` is refreshed whenever it is seen because its string cannot show that
    // its files changed.
    const linked = spec.startsWith('link:')
    if (
      !wasInstalled.has(name) ||
      unusable ||
      linked ||
      compare(installed, wanted) < 0 ||
      spec.startsWith('file:')
    ) {
      if (absent.length > 0) {
        console.error(
          `sync-companions: ${name} has no ${absent.join(', ')} — installing the image's copy`,
        )
      }
      // Both sides can be pnpm links — the destination into the live profile's store, the source
      // into the image's — so a link is recreated and files are dereferenced. The scope directory
      // may not exist yet on either path.
      await fs.mkdir(path.dirname(target), { recursive: true })
      await atomicReplace(target, staging =>
        spec.startsWith('link:')
          ? // A link spec is written relative to the manifest that carries it, so it has to be read
            // from there — the link itself lives in the live profile's node_modules.
            fs.symlink(path.resolve(baked, spec.slice('link:'.length)), staging)
          : fs.cp(path.join(baked, 'node_modules', name), staging, {
              recursive: true,
              dereference: true,
            }),
      )
      dependencies[name] = spec
      // Only a package that was not installed at all gets its bundle entry: one that is installed
      // but absent from the list was disabled on purpose and stays that way.
      if (!wasInstalled.has(name) && !bundles.includes(name)) {
        bundles.push(name)
      }
      changed = true
    }
  }

  if (changed) {
    await atomicReplace(liveManifest, staging =>
      fs.writeFile(staging, `${JSON.stringify(manifest, null, 2)}\n`),
    )
  }
}
