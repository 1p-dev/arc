#!/usr/bin/env bash
# Install or upgrade the static player-one-vault broker on a systemd host.

set -Eeuo pipefail

log() { printf '[player-one-vault-install] %s\n' "$*"; }
fail() { printf '[player-one-vault-install] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: sudo bash scripts/install-player-one-vault.sh --tag <12-char-source-sha> [options]

Options:
  --gateway-user <user>       Gateway service user (defaults to SUDO_USER)
  --image-repository <image>  Artefact image without a tag
  --container-runtime <cmd>   docker or podman
  --artefact-dir <dir>        Install player-one-vault and player-one-vault.sha256
                              from this directory (a downloaded CI artefact)
                              instead of pulling the image
  -h, --help                  Show this help

The installer requires root. It verifies the checksum published with the
artefact (in the thin image, or beside the binary with --artefact-dir),
creates separate broker and control identities, installs the system service,
and starts it. It never runs the broker as the gateway user.
EOF
}

TAG=""
GATEWAY_USER="${SUDO_USER:-}"
IMAGE_REPOSITORY="${PLAYER_ONE_VAULT_IMAGE_REPOSITORY:-ghcr.io/1p-dev/1p/vault-bin}"
CONTAINER_RUNTIME="${PLAYER_ONE_VAULT_CONTAINER_RUNTIME:-}"
ARTEFACT_DIR=""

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
    --artefact-dir)
      [[ $# -ge 2 ]] || fail '--artefact-dir requires a value'
      ARTEFACT_DIR="$2"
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
[[ "$GATEWAY_USER" != player-one-vault ]] || fail 'the gateway and broker must use different users'
[[ "$GATEWAY_USER" =~ ^[A-Za-z_][A-Za-z0-9_.-]*$ ]] \
  || fail 'the gateway user contains characters that cannot be written safely to the broker environment file'
for required_command in install mktemp mv sha256sum systemctl; do
  command -v "$required_command" >/dev/null 2>&1 || fail "required command not found: $required_command"
done

getent passwd "$GATEWAY_USER" >/dev/null || fail "gateway user does not exist: $GATEWAY_USER"
CONTROL_UID="$(id -u "$GATEWAY_USER")"
[[ "$CONTROL_UID" -ne 0 ]] || fail 'the gateway user must have a non-root UID'

if [[ -n "$ARTEFACT_DIR" ]]; then
  [[ -f "${ARTEFACT_DIR}/player-one-vault" && -f "${ARTEFACT_DIR}/player-one-vault.sha256" ]] \
    || fail "--artefact-dir must hold player-one-vault and player-one-vault.sha256: $ARTEFACT_DIR"
elif [[ -z "$CONTAINER_RUNTIME" ]]; then
  if command -v docker >/dev/null 2>&1; then
    CONTAINER_RUNTIME=docker
  elif command -v podman >/dev/null 2>&1; then
    CONTAINER_RUNTIME=podman
  else
    fail 'docker or podman is required to extract the verified artefact'
  fi
fi
[[ -n "$ARTEFACT_DIR" ]] || command -v "$CONTAINER_RUNTIME" >/dev/null 2>&1 \
  || fail "container runtime not found: $CONTAINER_RUNTIME"

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
UNIT_SOURCE="${SCRIPT_DIR}/../ops/deploy/systemd/player-one-vault.service"
[[ -f "$UNIT_SOURCE" ]] || fail "systemd unit is missing: $UNIT_SOURCE"

TMP_DIR="$(mktemp -d)"
CONTAINER_ID=""
cleanup() {
  if [[ -n "$CONTAINER_ID" ]]; then
    "$CONTAINER_RUNTIME" rm "$CONTAINER_ID" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$TMP_DIR"
}
trap cleanup EXIT

if [[ -n "$ARTEFACT_DIR" ]]; then
  IMAGE="${ARTEFACT_DIR} (tag ${TAG})"
  log "Using the artefact in ${ARTEFACT_DIR}"
  cp -- "${ARTEFACT_DIR}/player-one-vault" "${ARTEFACT_DIR}/player-one-vault.sha256" "${TMP_DIR}/"
else
  IMAGE="${IMAGE_REPOSITORY}:${TAG}"
  log "Pulling ${IMAGE}"
  "$CONTAINER_RUNTIME" pull "$IMAGE"
  CONTAINER_ID="$("$CONTAINER_RUNTIME" create "$IMAGE")"
  "$CONTAINER_RUNTIME" cp "${CONTAINER_ID}:/player-one-vault" "${TMP_DIR}/player-one-vault"
  "$CONTAINER_RUNTIME" cp "${CONTAINER_ID}:/player-one-vault.sha256" "${TMP_DIR}/player-one-vault.sha256"
  "$CONTAINER_RUNTIME" rm "$CONTAINER_ID" >/dev/null
  CONTAINER_ID=""
fi

(
  cd "$TMP_DIR"
  sha256sum --check player-one-vault.sha256
)
[[ -x "${TMP_DIR}/player-one-vault" ]] || chmod 0755 "${TMP_DIR}/player-one-vault"
if command -v readelf >/dev/null 2>&1 && readelf -l "${TMP_DIR}/player-one-vault" | grep -q INTERP; then
  fail 'the published player-one-vault binary is dynamically linked'
fi

if ! getent group player-one-vault >/dev/null; then
  groupadd --system player-one-vault
fi
if ! getent group player-one-vault-control >/dev/null; then
  groupadd --system player-one-vault-control
fi

validate_control_group() {
  local control_gid members primary_gid username
  local -a member_list
  control_gid="$(getent group player-one-vault-control | cut -d: -f3)"
  members="$(getent group player-one-vault-control | cut -d: -f4)"
  IFS=',' read -r -a member_list <<<"$members"
  for member in "${member_list[@]}"; do
    [[ -z "$member" || "$member" == player-one-vault || "$member" == "$GATEWAY_USER" ]] \
      || fail "player-one-vault-control contains an unexpected member: $member"
  done
  while IFS=: read -r username _ _ primary_gid _; do
    if [[ "$primary_gid" == "$control_gid" && "$username" != player-one-vault && "$username" != "$GATEWAY_USER" ]]; then
      fail "player-one-vault-control is the primary group of an unexpected user: $username"
    fi
  done < <(getent passwd)
}

validate_control_group

if getent passwd player-one-vault >/dev/null; then
  IFS=: read -r _ _ _ _ _ broker_home broker_shell <<<"$(getent passwd player-one-vault)"
  [[ "$(id -u player-one-vault)" -ne 0 ]] || fail 'existing player-one-vault user is root'
  [[ "$(id -u player-one-vault)" != "$(id -u "$GATEWAY_USER")" ]] || fail 'existing player-one-vault user shares the gateway UID'
  [[ "$(id -gn player-one-vault)" == player-one-vault ]] || fail 'existing player-one-vault user has an unexpected primary group'
  [[ "$broker_home" == /nonexistent ]] || fail 'existing player-one-vault user has an unexpected home directory'
  [[ "$broker_shell" == /usr/sbin/nologin || "$broker_shell" == /sbin/nologin || "$broker_shell" == /bin/false ]] \
    || fail 'existing player-one-vault user has a login shell'
  usermod --append --groups player-one-vault-control player-one-vault
else
  useradd --system --gid player-one-vault --groups player-one-vault-control \
    --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin player-one-vault
fi
usermod --append --groups player-one-vault-control "$GATEWAY_USER"
validate_control_group
for broker_group in $(id -nG player-one-vault); do
  [[ "$broker_group" == player-one-vault || "$broker_group" == player-one-vault-control ]] \
    || fail "player-one-vault belongs to an unexpected supplementary group: $broker_group"
done

printf 'PLAYER_ONE_VAULT_GATEWAY_UID=%s\n' "$CONTROL_UID" >"${TMP_DIR}/player-one-vault.env"
install -d -o root -g root -m 0755 \
  /usr/local/bin /usr/local/share/player-one-vault /etc/systemd/system
install -d -o root -g player-one-vault-control -m 0750 /etc/player-one-vault
install -o root -g root -m 0755 "${TMP_DIR}/player-one-vault" /usr/local/bin/.player-one-vault.new
mv -f /usr/local/bin/.player-one-vault.new /usr/local/bin/player-one-vault
install -o root -g root -m 0644 "${TMP_DIR}/player-one-vault.sha256" /usr/local/share/player-one-vault/player-one-vault.sha256
install -o root -g player-one-vault-control -m 0640 "${TMP_DIR}/player-one-vault.env" /etc/player-one-vault/player-one-vault.env
install -o root -g root -m 0644 "$UNIT_SOURCE" /etc/systemd/system/player-one-vault.service

systemctl daemon-reload
systemctl enable player-one-vault.service
if ! systemctl restart player-one-vault.service; then
  systemctl --no-pager --full status player-one-vault.service || true
  fail 'player-one-vault failed to start; the gateway was not changed and credential operations remain unavailable'
fi
systemctl is-active --quiet player-one-vault.service || fail 'player-one-vault did not remain active'

log "Installed ${IMAGE} as the dedicated player-one-vault service."
log "Refresh ${GATEWAY_USER}'s login or user service manager, then restart the gateway so it receives player-one-vault-control membership."
