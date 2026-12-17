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
import { existsSync } from 'node:fs'
import { chmod, chown, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

const CACHE = path.join(process.env.HOME ?? '/home/app', '.dsh/cache/ssh')
const ROOT = path.join(CACHE, 'root')
const SERVER = path.join(CACHE, 'server')
const CLIENT = path.join(CACHE, 'client')
const SSHD = path.join(ROOT, 'usr/sbin/sshd')
const SSH_CONFIG = path.join(process.env.HOME ?? '/home/app', '.ssh/config')
const HOST_KEY = path.join(SERVER, 'host_ed25519')
const CLIENT_KEY = path.join(CLIENT, 'id_ed25519')
const PRIVATE_FILE_MODE = 0o600
const PORT = 2222
const SSH_USER = 'app'
const SIDECAR_HOST = 'idsh-agent'
const LIB_DIRS = [
  path.join(ROOT, 'usr/lib/x86_64-linux-gnu'),
  path.join(ROOT, 'lib/x86_64-linux-gnu'),
]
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
  if (existsSync(SSHD)) {
    return
  }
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
  const start = `#!/bin/sh
set -e
PUID="\${PUID:-1000}"
PGID="\${PGID:-1000}"
# The image's placeholder app account is re-pointed at the host uid/gid, as the dsh entrypoint does.
groupmod -o -g "$PGID" app 2>/dev/null || true
sed -i "s|^app:x:[0-9]*:[0-9]*:|app:x:$PUID:$PGID:|" /etc/passwd
chmod 0644 /etc/passwd
chown -h "$PUID:$PGID" /home/app 2>/dev/null || true
if [ -n "\${NPM_REGISTRY:-}" ]; then
  printf 'registry=%s\\n' "$NPM_REGISTRY" > /home/app/.npmrc
  printf 'registry "%s"\\n' "$NPM_REGISTRY" > /home/app/.yarnrc
  chown "$PUID:$PGID" /home/app/.npmrc /home/app/.yarnrc
fi
mkdir -p /run/sshd
CONFIG=/tmp/idsh-sshd_config
cp ${path.join(SERVER, 'sshd_config')} "$CONFIG"
{
  echo "SetEnv GIT_BROKER_SOCKET=/home/app/.dsh/git-broker/broker.sock"
  echo "SetEnv GIT_CONFIG_GLOBAL=/home/app/.dsh/git-broker/gitconfig"
  for key in http_proxy https_proxy no_proxy; do
    value="$(printenv "$key" || true)"
    if [ -n "$value" ]; then
      echo "SetEnv $key=$value"
    fi
  done
} >> "$CONFIG"
chown "$PUID:$PGID" "$CONFIG"
export LD_LIBRARY_PATH=${LIB_DIRS.join(':')}
exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups ${SSHD} -D -e -f "$CONFIG"
`
  await writeFile(path.join(SERVER, 'start.sh'), start, { mode: 0o755 })
  await writeFile(
    path.join(CLIENT, 'ssh_config'),
    `Host ${SIDECAR_HOST}\n  HostName ${SIDECAR_HOST}\n  Port ${String(PORT)}\n  User ${SSH_USER}\n  IdentityFile ${CLIENT_KEY}\n  IdentitiesOnly yes\n  StrictHostKeyChecking yes\n  UserKnownHostsFile ${path.join(CLIENT, 'known_hosts')}\n`,
  )
}

async function addSshConfigAlias(): Promise<void> {
  let existing = ''
  try {
    existing = await readFile(SSH_CONFIG, 'utf8')
  } catch {
    await ensureDir(path.dirname(SSH_CONFIG))
  }
  const without = existing.replace(
    /# >>> idsh-agent >>>\r?\n[\s\S]*?# <<< idsh-agent <<<\r?\n?/u,
    '',
  )
  await writeFile(SSH_CONFIG, `${without.replace(/\n*$/u, '\n')}${SSH_CONFIG_BLOCK}`)
}

async function fixOwnership(): Promise<void> {
  if (processUid !== 0 && targetUid !== processUid) {
    return
  }
  if (processUid === 0) {
    quiet('chown', ['-R', `${String(targetUid)}:${String(targetGid)}`, CACHE])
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
  await addSshConfigAlias()
  await fixOwnership()
  if (processUid === 0) {
    await ensureDir('/run/sshd')
  }
  const env = { ...process.env, LD_LIBRARY_PATH: LIB_DIRS.join(':') }
  execFileSync(SSHD, ['-t', '-f', path.join(SERVER, 'sshd_config')], {
    env,
    stdio: 'inherit',
  })
  console.log(`agent-sidecar: sshd at ${SSHD}, host ${SIDECAR_HOST}:${String(PORT)}`)
}

await main()
