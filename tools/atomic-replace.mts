import fs from 'node:fs/promises'

/**
 * Puts whatever `write` leaves at the staging path in place of `target`, so the installed thing
 * keeps working until its replacement is complete and a failure leaves it exactly as it was.
 * Renaming is what makes the swap atomic — writing in place truncates first, sync or async alike.
 *
 * A regular file replaced by a regular file uses one rename (Node's rename replaces an existing
 * file on POSIX and Windows), so a process stop cannot leave the target absent. Directories and
 * symlinks cannot be renamed onto — and a directory cannot replace a regular file directly — so
 * those keep the parked-then-restored path.
 */
export const atomicReplace = async (
  target: string,
  write: (staging: string) => Promise<void>,
): Promise<void> => {
  const staging = `${target}.sync`
  const parked = `${target}.old`
  await fs.rm(staging, { recursive: true, force: true })
  try {
    await write(staging)
  } catch (error) {
    await fs.rm(staging, { recursive: true, force: true })
    throw error
  }

  const existing = await fs.lstat(target).catch(() => null)
  const staged = await fs.lstat(staging).catch(() => null)
  if (existing === null || (existing.isFile() && staged?.isFile() === true)) {
    try {
      await fs.rename(staging, target)
    } catch (error) {
      await fs.rm(staging, { recursive: true, force: true })
      throw error
    }
    return
  }

  // A directory cannot be renamed onto, so the old one is parked next to the target first and only
  // dropped once the swap succeeded — and put back if it did not, so the installed thing is never
  // left absent for the next boot to trip over. A dangling link is an entry that has to be moved
  // out of the way too: renaming a directory onto it fails instead.
  await fs.rm(parked, { recursive: true, force: true })
  await fs.rename(target, parked)
  try {
    await fs.rename(staging, target)
  } catch (error) {
    await fs.rename(parked, target).catch(() => null)
    await fs.rm(staging, { recursive: true, force: true })
    throw error
  }
  await fs.rm(parked, { recursive: true, force: true })
}
