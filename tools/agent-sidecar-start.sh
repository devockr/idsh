#!/bin/sh
# Start the agent execution sidecar's sshd from the cached OpenSSH tree.
#
# This script belongs to the image (root-owned); it is deliberately not generated into the
# app-writable cache. The sshd itself is executed only after setpriv drops to the deployment uid.
set -e

PUID="${PUID:-1000}"
PGID="${PGID:-1000}"
unset LD_LIBRARY_PATH

case "$(uname -m)" in
  x86_64) MULTIARCH=x86_64-linux-gnu ;;
  aarch64 | arm64) MULTIARCH=aarch64-linux-gnu ;;
  *)
    echo "agent-sidecar: unsupported architecture $(uname -m)" >&2
    exit 1
    ;;
esac

# The image's placeholder app account is re-pointed at the host uid/gid, as the dsh entrypoint does.
groupmod -o -g "$PGID" app 2> /dev/null || true
sed -i "s|^app:x:[0-9]*:[0-9]*:|app:x:$PUID:$PGID:|" /etc/passwd
chmod 0644 /etc/passwd
chown -h "$PUID:$PGID" /home/app 2> /dev/null || true

if [ -n "${NPM_REGISTRY:-}" ]; then
  printf 'registry=%s\n' "$NPM_REGISTRY" > /home/app/.npmrc
  printf 'registry "%s"\n' "$NPM_REGISTRY" > /home/app/.yarnrc
  chown "$PUID:$PGID" /home/app/.npmrc /home/app/.yarnrc
fi

mkdir -p /run/sshd
CONFIG=/tmp/idsh-sshd_config
cp /home/app/.dsh/cache/ssh/server/sshd_config "$CONFIG"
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

ROOT=/home/app/.dsh/cache/ssh/root
# Set LD_LIBRARY_PATH after setpriv has dropped privileges: setpriv itself must load only the
# image's system libraries, never a cached copy an app user could replace.
exec setpriv --reuid="$PUID" --regid="$PGID" --clear-groups \
  /usr/bin/env "LD_LIBRARY_PATH=$ROOT/usr/lib/$MULTIARCH:$ROOT/lib/$MULTIARCH" \
  "$ROOT/usr/sbin/sshd" -D -e -f "$CONFIG"
