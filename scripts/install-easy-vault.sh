#!/usr/bin/env bash
# Install or upgrade the static easy-vault broker on a systemd host.

set -Eeuo pipefail

log() { printf '[easy-vault-install] %s\n' "$*"; }
fail() { printf '[easy-vault-install] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: sudo bash scripts/install-easy-vault.sh --tag <12-char-source-sha> [options]

Options:
  --gateway-user <user>       Gateway service user (defaults to SUDO_USER)
  --image-repository <image>  Artefact image without a tag
  --container-runtime <cmd>   docker or podman
  -h, --help                  Show this help

The installer requires root. It installs the runtime-principal helper and its
local SSH dependencies, verifies the checksum published in the thin artefact
image, creates separate broker and control identities, installs the system
service, and starts it. It never runs the broker as the gateway user.
EOF
}

TAG=""
GATEWAY_USER="${SUDO_USER:-}"
IMAGE_REPOSITORY="${EASY_VAULT_IMAGE_REPOSITORY:-ghcr.io/agency-agent/easy-vault-bin}"
CONTAINER_RUNTIME="${EASY_VAULT_CONTAINER_RUNTIME:-}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tag)
      [[ $# -ge 2 ]] || fail '--tag requires a value'
      TAG="$2"
      shift 2
      ;;
    --gateway-user)
      [[ $# -ge 2 ]] || fail '--gateway-user requires a value'
      GATEWAY_USER="$2"
      shift 2
      ;;
    --image-repository)
      [[ $# -ge 2 ]] || fail '--image-repository requires a value'
      IMAGE_REPOSITORY="$2"
      shift 2
      ;;
    --container-runtime)
      [[ $# -ge 2 ]] || fail '--container-runtime requires a value'
      CONTAINER_RUNTIME="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fail "unknown argument: $1"
      ;;
  esac
done

[[ "${EUID}" -eq 0 ]] || fail 'run this installer as root (for example, with sudo)'
[[ "$TAG" =~ ^[0-9a-f]{12}$ ]] || fail '--tag must be the immutable 12-character source commit tag; latest is not accepted'
[[ -n "$GATEWAY_USER" ]] || fail '--gateway-user is required when SUDO_USER is unavailable'
[[ "$GATEWAY_USER" != root ]] || fail 'the gateway user must not be root'
[[ "$GATEWAY_USER" != easy-vault ]] || fail 'the gateway and broker must use different users'
[[ "$GATEWAY_USER" =~ ^[A-Za-z_][A-Za-z0-9_.-]*$ ]] \
  || fail 'the gateway user contains characters that cannot be written safely to sudoers'
for required_command in install mktemp mv sha256sum systemctl; do
  command -v "$required_command" >/dev/null 2>&1 || fail "required command not found: $required_command"
done

RUNTIME_COMMANDS=(
  awk bash cmp cut dirname env find flock getent groupadd id install mktemp
  pkill readlink rm ssh ssh-keygen ssh-keyscan sshd setfacl stat sudo useradd usermod visudo
)

install_runtime_dependencies() {
  local command_name
  local -a missing_commands=()
  for command_name in "${RUNTIME_COMMANDS[@]}"; do
    command -v "$command_name" >/dev/null 2>&1 || missing_commands+=("$command_name")
  done
  [[ "${#missing_commands[@]}" -gt 0 ]] || return 0

  log "Installing runtime-principal dependencies for: ${missing_commands[*]}"
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update
    env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      acl bash coreutils diffutils findutils libc-bin mawk \
      openssh-client openssh-server passwd procps sudo util-linux
  elif command -v dnf >/dev/null 2>&1; then
    dnf install -y \
      acl bash coreutils diffutils findutils gawk glibc-common \
      openssh-clients openssh-server procps-ng shadow-utils sudo util-linux
  elif command -v yum >/dev/null 2>&1; then
    yum install -y \
      acl bash coreutils diffutils findutils gawk glibc-common \
      openssh-clients openssh-server procps-ng shadow-utils sudo util-linux
  else
    fail "runtime-principal dependencies are missing (${missing_commands[*]}) and no supported package manager is available"
  fi

  for command_name in "${RUNTIME_COMMANDS[@]}"; do
    command -v "$command_name" >/dev/null 2>&1 \
      || fail "runtime-principal dependency remains unavailable after installation: $command_name"
  done
}

install_runtime_dependencies
getent passwd "$GATEWAY_USER" >/dev/null || fail "gateway user does not exist: $GATEWAY_USER"
CONTROL_UID="$(id -u "$GATEWAY_USER")"
[[ "$CONTROL_UID" -ne 0 ]] || fail 'the gateway user must have a non-root UID'

if [[ -z "$CONTAINER_RUNTIME" ]]; then
  if command -v docker >/dev/null 2>&1; then
    CONTAINER_RUNTIME=docker
  elif command -v podman >/dev/null 2>&1; then
    CONTAINER_RUNTIME=podman
  else
    fail 'docker or podman is required to extract the verified artefact'
  fi
fi
command -v "$CONTAINER_RUNTIME" >/dev/null 2>&1 || fail "container runtime not found: $CONTAINER_RUNTIME"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
UNIT_SOURCE="${SCRIPT_DIR}/../ops/deploy/systemd/easy-vault.service"
RUNTIME_HELPER_SOURCE="${SCRIPT_DIR}/../plugin/scripts/runtime-principal.sh"
[[ -f "$UNIT_SOURCE" ]] || fail "systemd unit is missing: $UNIT_SOURCE"
[[ -f "$RUNTIME_HELPER_SOURCE" ]] || fail "runtime principal helper is missing: $RUNTIME_HELPER_SOURCE"

TMP_DIR="$(mktemp -d)"
CONTAINER_ID=""
cleanup() {
  if [[ -n "$CONTAINER_ID" ]]; then
    "$CONTAINER_RUNTIME" rm "$CONTAINER_ID" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$TMP_DIR"
}
trap cleanup EXIT

IMAGE="${IMAGE_REPOSITORY}:${TAG}"
log "Pulling ${IMAGE}"
"$CONTAINER_RUNTIME" pull "$IMAGE"
CONTAINER_ID="$("$CONTAINER_RUNTIME" create "$IMAGE")"
"$CONTAINER_RUNTIME" cp "${CONTAINER_ID}:/easy-vault" "${TMP_DIR}/easy-vault"
"$CONTAINER_RUNTIME" cp "${CONTAINER_ID}:/easy-vault.sha256" "${TMP_DIR}/easy-vault.sha256"
"$CONTAINER_RUNTIME" rm "$CONTAINER_ID" >/dev/null
CONTAINER_ID=""

(
  cd "$TMP_DIR"
  sha256sum --check easy-vault.sha256
)
[[ -x "${TMP_DIR}/easy-vault" ]] || chmod 0755 "${TMP_DIR}/easy-vault"
if command -v readelf >/dev/null 2>&1 && readelf -l "${TMP_DIR}/easy-vault" | grep -q INTERP; then
  fail 'the published easy-vault binary is dynamically linked'
fi

if ! getent group easy-vault >/dev/null; then
  groupadd --system easy-vault
fi
if ! getent group easy-vault-control >/dev/null; then
  groupadd --system easy-vault-control
fi

validate_control_group() {
  local control_gid members primary_gid username
  local -a member_list
  control_gid="$(getent group easy-vault-control | cut -d: -f3)"
  members="$(getent group easy-vault-control | cut -d: -f4)"
  IFS=',' read -r -a member_list <<<"$members"
  for member in "${member_list[@]}"; do
    [[ -z "$member" || "$member" == easy-vault || "$member" == "$GATEWAY_USER" ]] \
      || fail "easy-vault-control contains an unexpected member: $member"
  done
  while IFS=: read -r username _ _ primary_gid _; do
    if [[ "$primary_gid" == "$control_gid" && "$username" != easy-vault && "$username" != "$GATEWAY_USER" ]]; then
      fail "easy-vault-control is the primary group of an unexpected user: $username"
    fi
  done < <(getent passwd)
}

validate_control_group

if getent passwd easy-vault >/dev/null; then
  IFS=: read -r _ _ _ _ _ broker_home broker_shell <<<"$(getent passwd easy-vault)"
  [[ "$(id -u easy-vault)" -ne 0 ]] || fail 'existing easy-vault user is root'
  [[ "$(id -u easy-vault)" != "$(id -u "$GATEWAY_USER")" ]] || fail 'existing easy-vault user shares the gateway UID'
  [[ "$(id -gn easy-vault)" == easy-vault ]] || fail 'existing easy-vault user has an unexpected primary group'
  [[ "$broker_home" == /nonexistent ]] || fail 'existing easy-vault user has an unexpected home directory'
  [[ "$broker_shell" == /usr/sbin/nologin || "$broker_shell" == /sbin/nologin || "$broker_shell" == /bin/false ]] \
    || fail 'existing easy-vault user has a login shell'
  usermod --append --groups easy-vault-control easy-vault
else
  useradd --system --gid easy-vault --groups easy-vault-control \
    --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin easy-vault
fi
usermod --append --groups easy-vault-control "$GATEWAY_USER"
validate_control_group
for broker_group in $(id -nG easy-vault); do
  [[ "$broker_group" == easy-vault || "$broker_group" == easy-vault-control ]] \
    || fail "easy-vault belongs to an unexpected supplementary group: $broker_group"
done

printf 'EASY_VAULT_GATEWAY_UID=%s\n' "$CONTROL_UID" >"${TMP_DIR}/easy-vault.env"
# One stanza, no Defaults: sudo-rs (Ubuntu 26.04+) rejects closefrom_override
# and one invalid file invalidates the whole sudoers set (#622). The setting
# only permitted `sudo -C`, which the gateway never passes.
printf '%s ALL=(root) NOPASSWD: /usr/local/bin/runtime-principal\n' "$GATEWAY_USER" \
  >"${TMP_DIR}/runtime-principal.sudoers"
chmod 0440 "${TMP_DIR}/runtime-principal.sudoers"
visudo -cf "${TMP_DIR}/runtime-principal.sudoers" >/dev/null \
  || fail 'runtime-principal sudoers rule is invalid'

install -d -o root -g root -m 0755 \
  /usr/local/bin /usr/local/share/easy-vault /etc/systemd/system /etc/sudoers.d \
  /etc/ssh/authorized_keys /etc/ssh/sshd_config.d /run/sshd
install -d -o root -g easy-vault-control -m 0750 /etc/easy-vault
install -o root -g root -m 0755 "${TMP_DIR}/easy-vault" /usr/local/bin/.easy-vault.new
mv -f /usr/local/bin/.easy-vault.new /usr/local/bin/easy-vault
ln -sfn easy-vault /usr/local/bin/easy
install -o root -g root -m 0755 "$RUNTIME_HELPER_SOURCE" /usr/local/bin/.runtime-principal.new
mv -f /usr/local/bin/.runtime-principal.new /usr/local/bin/runtime-principal
install -o root -g root -m 0644 "${TMP_DIR}/easy-vault.sha256" /usr/local/share/easy-vault/easy-vault.sha256
install -o root -g easy-vault-control -m 0640 "${TMP_DIR}/easy-vault.env" /etc/easy-vault/easy-vault.env
install -o root -g root -m 0644 "$UNIT_SOURCE" /etc/systemd/system/easy-vault.service
install -o root -g root -m 0440 \
  "${TMP_DIR}/runtime-principal.sudoers" /etc/sudoers.d/52-runtime-principal-gateway

ssh-keygen -A
sshd -t || fail 'sshd rejected its configuration; runtime principal transport was not started'
SSH_SERVICE=""
for service_name in ssh.service sshd.service; do
  if systemctl cat "$service_name" >/dev/null 2>&1; then
    SSH_SERVICE="$service_name"
    break
  fi
done
[[ -n "$SSH_SERVICE" ]] || fail 'no supported OpenSSH systemd service was found'
systemctl enable --now "$SSH_SERVICE"
systemctl reload "$SSH_SERVICE"
systemctl is-active --quiet "$SSH_SERVICE" || fail 'local SSH transport did not remain active'
ssh-keyscan -T 5 -t ed25519 127.0.0.1 >/dev/null 2>&1 \
  || fail 'local SSH transport is not reachable on 127.0.0.1:22'

systemctl daemon-reload
systemctl enable easy-vault.service
if ! systemctl restart easy-vault.service; then
  systemctl --no-pager --full status easy-vault.service || true
  fail 'easy-vault failed to start; the gateway was not changed and credential operations remain unavailable'
fi
systemctl is-active --quiet easy-vault.service || fail 'easy-vault did not remain active'

log "Installed ${IMAGE} as the dedicated easy-vault service."
log "Installed /usr/local/bin/runtime-principal and reloaded ${SSH_SERVICE}."
log "Refresh ${GATEWAY_USER}'s login or user service manager, then restart the gateway so it receives easy-vault-control membership."
