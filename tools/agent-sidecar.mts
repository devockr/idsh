#!/usr/bin/env node
/**
 * Provision the agent execution sidecar's SSH material under ~/.dsh/cache.
 *
 * The sidecar is the same image with the host-broker socket deliberately left out, so the model's
 * shell tools can run there while host-ops keeps the socket in the dsh container. OpenSSH is taken
 * apart into the cache rather than installed into the image: the cache survives image rebuilds and
 * the sidecar runs the cached sshd as the unprivileged app user.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, statSync } from 'node:fs'
import { chmod, chown, lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

const CACHE = path.join(process.env.HOME ?? '/home/app', '.dsh/cache/ssh')
const ROOT = path.join(CACHE, 'root')
const SERVER = path.join(CACHE, 'server')
const CLIENT = path.join(CACHE, 'client')
const SSHD = path.join(ROOT, 'usr/sbin/sshd')
const SSH_CONFIG = path.join(process.env.HOME ?? '/home/app', '.ssh/config')
const HOST_KEY = path.join(SERVER, 'host_ed25519')
const CLIENT_KEY = path.join(CLIENT, 'id_ed25519')
const COMPLETE_MARKER = path.join(ROOT, '.complete')
const PRIVATE_FILE_MODE = 0o600
const PORT = 2222
const SSH_USER = 'app'
const SIDECAR_HOST = 'idsh-agent'
const MULTIARCH = multiarchOf(process.arch)
const LIB_DIRS = [path.join(ROOT, 'usr/lib', MULTIARCH), path.join(ROOT, 'lib', MULTIARCH)]
const APT_OPTIONS = [
  '-o',
  `Dir::State::lists=${path.join(CACHE, 'apt/lists')}`,
  '-o',
  `Dir::Cache=${path.join(CACHE, 'apt/cache')}`,
  '-o',
  `Dir::Cache::archives=${path.join(CACHE, 'apt/cache/archives')}`,
  '-o',
  'Debug::NoLocking=1',
]
/** The packages needed beyond what the image already carries, with the cache's own apt state. */
const PACKAGES = ['openssh-server', 'libwrap0', 'libnsl2', 'libtirpc3']
const SSH_CONFIG_BLOCK = `# >>> idsh-agent >>>
Host ${SIDECAR_HOST}
  HostName ${SIDECAR_HOST}
  Port ${PORT}
  User ${SSH_USER}
  IdentityFile ${CLIENT_KEY}
  IdentitiesOnly yes
  StrictHostKeyChecking yes
  UserKnownHostsFile ${path.join(CLIENT, 'known_hosts')}
# <<< idsh-agent <<<
`

const processUid = process.getuid?.()
const processGid = process.getgid?.()
const targetUid = Number(process.env.PUID ?? processUid ?? 0)
const targetGid = Number(process.env.PGID ?? processGid ?? 0)

function multiarchOf(arch: string): string {
  switch (arch) {
    case 'x64':
      return 'x86_64-linux-gnu'
    case 'arm64':
      return 'aarch64-linux-gnu'
    default:
      throw new Error(`agent-sidecar: unsupported architecture ${arch}`)
  }
}

function run(program: string, args: readonly string[], cwd?: string): void {
  execFileSync(program, args, { cwd, stdio: 'inherit' })
}

function quiet(program: string, args: readonly string[], cwd?: string): void {
  execFileSync(program, args, { cwd, stdio: 'ignore' })
}

async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o755 })
}

async function ensureSshd(): Promise<void> {
  await ensureDir(ROOT)
  const complete = existsSync(COMPLETE_MARKER) && existsSync(SSHD)
  const ownedByRoot =
    processUid !== 0 || (complete && statSync(ROOT).uid === 0 && statSync(SSHD).uid === 0)
  if (complete && ownedByRoot) {
    return
  }
  // An interrupted extraction can leave sshd behind without the libraries or config it needs;
  // an existing binary is not proof of a complete tree.
  await rm(ROOT, { recursive: true, force: true })
  await ensureDir(ROOT)
  const lists = path.join(CACHE, 'apt/lists')
  const archives = path.join(CACHE, 'apt/cache/archives')
  const debs = path.join(CACHE, 'apt/debs')
  await ensureDir(path.join(lists, 'partial'))
  await ensureDir(path.join(archives, 'partial'))
  await rm(debs, { recursive: true, force: true })
  await ensureDir(debs)
  try {
    run('apt-get', [...APT_OPTIONS, 'update'])
    run('apt-get', [...APT_OPTIONS, 'download', ...PACKAGES], debs)
    for (const file of await readdir(debs)) {
      if (file.endsWith('.deb')) {
        run('dpkg-deb', ['-x', path.join(debs, file), ROOT])
      }
    }
  } finally {
    await rm(debs, { recursive: true, force: true })
  }
  quiet('chmod', ['-R', 'a+rX', ROOT])
  await writeFile(COMPLETE_MARKER, 'ok\n', { mode: 0o644 })
}

async function ensureKey(file: string): Promise<void> {
  if (existsSync(file)) {
    return
  }
  quiet('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', file])
}

async function generateKeys(): Promise<void> {
  await ensureDir(SERVER)
  await ensureDir(CLIENT)
  await ensureKey(HOST_KEY)
  await ensureKey(CLIENT_KEY)
  const hostPublic = await readFile(`${HOST_KEY}.pub`, 'utf8')
  const clientPublic = await readFile(`${CLIENT_KEY}.pub`, 'utf8')
  await writeFile(path.join(SERVER, 'authorized_keys'), clientPublic, { mode: 0o600 })
  const [type = '', key = ''] = hostPublic.trim().split(/\s+/u)
  await writeFile(
    path.join(CLIENT, 'known_hosts'),
    `[${SIDECAR_HOST}]:${String(PORT)} ${type} ${key}\n`,
  )
}

async function writeConfigs(): Promise<void> {
  const sshdConfig = [
    `Port ${String(PORT)}`,
    'ListenAddress 0.0.0.0',
    `HostKey ${HOST_KEY}`,
    'PidFile /tmp/idsh-sshd.pid',
    'UsePAM no',
    'PasswordAuthentication no',
    'KbdInteractiveAuthentication no',
    'PermitRootLogin no',
    'PubkeyAuthentication yes',
    `AuthorizedKeysFile ${path.join(SERVER, 'authorized_keys')}`,
    'StrictModes no',
    'UseDNS no',
    `AllowUsers ${SSH_USER}`,
    'PermitTunnel no',
    'AllowTcpForwarding no',
    'X11Forwarding no',
    'LogLevel INFO',
    'Subsystem sftp internal-sftp',
    '',
  ].join('\n')
  await writeFile(path.join(SERVER, 'sshd_config'), sshdConfig, { mode: 0o600 })
  await rm(path.join(SERVER, 'start.sh'), { force: true })
  await writeFile(
    path.join(CLIENT, 'ssh_config'),
    `Host ${SIDECAR_HOST}\n  HostName ${SIDECAR_HOST}\n  Port ${String(PORT)}\n  User ${SSH_USER}\n  IdentityFile ${CLIENT_KEY}\n  IdentitiesOnly yes\n  StrictHostKeyChecking yes\n  UserKnownHostsFile ${path.join(CLIENT, 'known_hosts')}\n`,
  )
}

async function addSshConfigAlias(): Promise<boolean> {
  let exists = false
  try {
    const info = await lstat(SSH_CONFIG)
    if (info.isSymbolicLink()) {
      console.warn(`agent-sidecar: ${SSH_CONFIG} is a symlink; leaving it to the deployment`)
      return false
    }
    exists = true
  } catch (error: unknown) {
    if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error
    }
    await ensureDir(path.dirname(SSH_CONFIG))
  }
  const existing = exists ? await readFile(SSH_CONFIG, 'utf8') : ''
  const without = existing.replace(
    /# >>> idsh-agent >>>\r?\n[\s\S]*?# <<< idsh-agent <<<\r?\n?/u,
    '',
  )
  await writeFile(SSH_CONFIG, `${without.replace(/\n*$/u, '\n')}${SSH_CONFIG_BLOCK}`)
  return true
}

async function fixOwnership(wroteSshConfig: boolean): Promise<void> {
  if (processUid !== 0 && targetUid !== processUid) {
    return
  }
  if (processUid === 0) {
    // Root executes the cached sshd only after setpriv; the cached OpenSSH tree itself stays
    // root-owned and read-only to the deployment user. Only the server/client state changes owner.
    quiet('chmod', ['0755', CACHE])
    quiet('chown', ['0:0', CACHE])
    quiet('chown', ['-R', `${String(targetUid)}:${String(targetGid)}`, SERVER, CLIENT])
  }
  if (!wroteSshConfig) {
    return
  }
  try {
    await chown(SSH_CONFIG, targetUid, targetGid)
    await chmod(SSH_CONFIG, PRIVATE_FILE_MODE)
  } catch {
    // A deployment may hand us an SSH config it owns; keep its mode when it is not ours.
  }
}

async function main(): Promise<void> {
  await ensureDir(CACHE)
  await ensureSshd()
  await generateKeys()
  await writeConfigs()
  const wroteSshConfig = await addSshConfigAlias()
  await fixOwnership(wroteSshConfig)
  if (processUid === 0) {
    await ensureDir('/run/sshd')
  }
  const libraryPath = LIB_DIRS.join(':')
  const env = { ...process.env, LD_LIBRARY_PATH: libraryPath }
  const validation = ['-t', '-f', path.join(SERVER, 'sshd_config')]
  if (processUid === 0) {
    const cleanEnv = { ...process.env }
    delete cleanEnv['LD_LIBRARY_PATH']
    execFileSync(
      'setpriv',
      [
        '--reuid',
        String(targetUid),
        '--regid',
        String(targetGid),
        '--clear-groups',
        '/usr/bin/env',
        `LD_LIBRARY_PATH=${libraryPath}`,
        SSHD,
        ...validation,
      ],
      { env: cleanEnv, stdio: 'inherit' },
    )
  } else {
    execFileSync(SSHD, validation, { env, stdio: 'inherit' })
  }
  console.log(`agent-sidecar: sshd at ${SSHD}, host ${SIDECAR_HOST}:${String(PORT)}`)
}

await main()
