#!/usr/bin/env bash
# setup-shared-tool-caches.sh -- opt a bare-metal host into the shared npm/pip caches (#396).
#
# The container image gets all of this from the Dockerfile and ops/deploy/start.sh;
# bare-metal hosts (mai, host.example.com) have none of it, so every runtime principal
# still builds a private ~/.npm inside its home. This script provides the host
# side: the player-one-tools group, the group-granted cache directories under the
# runtime state dir, and traverse-only ACLs on the ancestors (mirroring the
# per-principal workspace traverse grants the runtime-principal helper makes).
#
# The runtime service still needs NPM_CONFIG_CACHE and PIP_CACHE_DIR in its
# environment (a systemd drop-in) so the values project into isolated runs;
# this script prints the drop-in lines for the host it ran on.
#
# Idempotent. Run as root ON the host:
#   sudo bash setup-shared-tool-caches.sh <gateway-user> [state-dir]

set -euo pipefail

user="${1:?usage: setup-shared-tool-caches.sh <gateway-user> [state-dir]}"
home_dir=$(getent passwd "$user" | cut -d: -f6)
[ -n "$home_dir" ] || { echo "error: cannot resolve home for $user" >&2; exit 1; }
state_dir="${2:-$home_dir/.1p}"
[ -d "$state_dir" ] || { echo "error: state dir does not exist: $state_dir" >&2; exit 1; }

command -v setfacl >/dev/null || { echo "error: setfacl is required (acl package)" >&2; exit 1; }

# Match the container's gid where free; any gid works, membership is by name.
if ! getent group player-one-tools >/dev/null; then
  groupadd -g 1900 player-one-tools 2>/dev/null || groupadd player-one-tools
fi
id -nG "$user" | tr ' ' '\n' | grep -qx player-one-tools || usermod -aG player-one-tools "$user"

tools="$state_dir/tools"
install -d -o "$user" -g player-one-tools "$tools" "$tools/npm-cache" "$tools/pip-cache"
for dir in "$tools" "$tools/npm-cache" "$tools/pip-cache"; do
  chgrp player-one-tools "$dir"
  chmod 2775 "$dir"
  # setgid carries the group down; the default ACL is what carries group-write
  # down (mode alone follows the creator's umask). Same contract as start.sh.
  setfacl -m g:player-one-tools:rwx -d -m g:player-one-tools:rwx "$dir"
done

# Traverse only, no read: principals may pass through the runtime home and the
# state dir to reach the cache tree, nothing more.
setfacl -m g:player-one-tools:--x "$home_dir" "$state_dir"

echo "shared tool caches ready at $tools (group player-one-tools)"
echo
echo "Now add the environment to the gateway service (as $user):"
echo "  mkdir -p ~/.config/systemd/user/player-one-gateway.service.d"
echo "  printf '[Service]\\nEnvironment=NPM_CONFIG_CACHE=$tools/npm-cache\\nEnvironment=PIP_CACHE_DIR=$tools/pip-cache\\n' \\"
echo "    > ~/.config/systemd/user/player-one-gateway.service.d/71-shared-tool-caches.conf"
echo "  systemctl --user daemon-reload && systemctl --user restart player-one-gateway"
echo
echo "THEN LOG THE USER OUT AND BACK IN, or reboot. This is not optional and a"
echo "service restart does not do it: every 'systemctl --user' service inherits the"
echo "supplementary groups the systemd USER MANAGER had when IT started, and that"
echo "manager predates the player-one-tools group you just created. Until it restarts, the"
echo "gateway is not in player-one-tools and cannot write to or reclaim anything under"
echo "$tools -- it fails with EACCES while every permission and ACL above looks"
echo "correct. Cost several hours on mai, 2026-08-17 (#415)."
echo
echo "  loginctl terminate-user $user      # or reboot"
echo
echo "Verify, do not assume:"
echo "  pgrep -f 'openclaw.*gateway' | tail -1 | xargs -I{} grep ^Groups /proc/{}/status"
echo "  # $(getent group player-one-tools | cut -d: -f3) must appear in that list"
