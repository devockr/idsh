/**
 * Checks shared by the approval socket and a host-layout change: the directory dsh mounts must be
 * private, contain only the socket, and live beneath a host-controlled path.
 */
import type { Stats } from 'node:fs'
import { lstat, readdir, stat } from 'node:fs/promises'
import path from 'node:path'

import { FORBIDDEN_DIRECTORY_BITS, STICKY_DIRECTORY_BIT } from './constants.ts'

/** The socket directory is mounted read-only into dsh; anything else in it would be readable there. */
export async function assertSocketDirectory(
  socket: string,
  label = '--gcb-socket',
): Promise<boolean> {
  const directory = path.dirname(socket)
  let entries: string[]
  let directoryStats: Stats
  try {
    entries = await readdir(directory)
    directoryStats = await stat(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false
    }
    throw new Error(
      `${label} directory could not be read: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  if ((directoryStats.mode & FORBIDDEN_DIRECTORY_BITS) !== 0) {
    throw new Error(`${label} directory ${directory} must not be group- or world-writable`)
  }
  const uid = process.getuid?.()
  if (uid != null && directoryStats.uid !== uid && directoryStats.uid !== 0) {
    throw new Error(`${label} directory ${directory} must be owned by the host user or root`)
  }
  const name = path.basename(socket)
  if (entries.some(entry => entry !== name)) {
    throw new Error(
      `${label} directory ${directory} must contain only ${name}; dsh mounts the directory read-only`,
    )
  }
  if (!entries.includes(name)) {
    return true
  }
  let socketStats: Stats
  try {
    socketStats = await lstat(socket)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return true
    }
    throw new Error(
      `${label} could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  if (!socketStats.isSocket()) {
    throw new Error(`${label} ${socket} must be a socket; dsh mounts the directory read-only`)
  }
  return true
}

/** A host user who can rename a parent could replace the approval socket after startup. */
export async function assertSocketPathParents(
  socket: string,
  directoryExists: boolean,
  label = '--gcb-socket',
): Promise<void> {
  let directory = path.dirname(socket)
  let missing = !directoryExists
  for (;;) {
    const parent = path.dirname(directory)
    if (parent === directory) {
      return
    }
    let stats: Stats
    try {
      stats = await stat(parent)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        missing = true
        directory = parent
        continue
      }
      throw new Error(
        `${label} path component could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
    const uid = process.getuid?.()
    if (uid != null && stats.uid !== uid && stats.uid !== 0) {
      throw new Error(`${label} path component ${parent} must be owned by the host user or root`)
    }
    const sticky = (stats.mode & STICKY_DIRECTORY_BIT) !== 0
    if ((stats.mode & FORBIDDEN_DIRECTORY_BITS) !== 0 && (missing || !sticky)) {
      throw new Error(`${label} path component ${parent} must not be group- or world-writable`)
    }
    missing = false
    directory = parent
  }
}
