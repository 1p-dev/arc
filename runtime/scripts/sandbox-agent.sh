#!/usr/bin/env bash
# sandbox-agent.sh -- per-agent Linux sandbox + shared workspace lifecycle.
#
# MODEL (Phase 1: plain Unix)
#   Each agent gets an unprivileged Linux user, SSH keypair, and a workspace
#   under a root-owned home. SSH runs commands as the agent user under /bin/sh,
#   and nothing the user writes is read by a later session (see
#   SANDBOX_LOGIN_SHELL).
#   Isolation between agents in the same pod is by uid + mode-700 homes.
#   Isolation between tenants is by pod boundary (K8s). No bwrap, no
#   namespaces, no special capabilities -- works in default-capability
#   containers.
#
#   Shares are named directories whose visibility depends on Linux group
#   membership. Two groups per share: oc-wsrw-<name> (read-write) and
#   oc-wsro-<name> (read-only, enforced via POSIX ACL).
#
# SURFACE
#   agent create <id>                  provision OS sandbox resources only
#       [--admin]                      grant this agent admin rights to run
#                                      sandbox-agent (for Mai / coordinator)
#       [--no-register]                accepted legacy no-op; registration is
#                                      always owned by Player One's transaction
#   agent delete <id>                  reverse OS sandbox resources only
#       [--no-unregister]              accepted legacy no-op
#   agent list
#   agent info <id>
#
#   share create <name>
#   share delete <name>
#   share list
#   share info <name>
#   share grant <name> <agent-id> --mode rw|ro
#   share revoke <name> <agent-id>
#
#   pkg update                    apt-get update
#   pkg install <package>...      apt-get install -y (pod-wide)
#   pkg remove <package>...       apt-get remove -y
#
#   admin enable  <agent-id>      grant NOPASSWD sudoers to run sandbox-agent
#   admin disable <agent-id>      revoke it
#
#   bind ...                      RETIRED (2026-07-03). Workspace shares are
#                                 pure DB access grants served host-side by
#                                 the plugin's sandbox KB tools
#                                 (sandbox_search_get_file); nothing is
#                                 mounted. Bind mounts needed CAP_SYS_ADMIN,
#                                 which k8s pods lack.
#
#   check  [<agent-id>] [--gateway-user <name>]
#   repair [<agent-id>] [--prune]   scoped repair fixes only that agent;
#                                   tenant-wide findings are left as skipped
#
# ENVIRONMENT
#   SANDBOX_UID_MIN     default 20000
#   SANDBOX_UID_MAX     default 20999
#   SANDBOX_GID_MIN     default 21000
#   SANDBOX_GID_MAX     default 21999
#   SANDBOX_SHARES_ROOT default /var/sandbox/shares
#   SANDBOX_KEY_DIR     explicit override; default is derived from the
#                       runtime user's config home: <gw-home>/.1p/sandbox-keys
#   GATEWAY_USER        runtime uid check target; default $SUDO_USER,
#                       falling back to $USER
#   PLAYER_ONE_CONFIG_PATH  explicit config file
#   PLAYER_ONE_STATE_DIR    explicit state dir
#
# IDEMPOTENCE
#   create/grant are safe to re-run. delete/revoke are no-ops when absent.
#   check never mutates. repair creates missing; --prune also removes orphans.

set -euo pipefail

SANDBOX_UID_MIN="${SANDBOX_UID_MIN:-20000}"
SANDBOX_UID_MAX="${SANDBOX_UID_MAX:-20999}"
SANDBOX_GID_MIN="${SANDBOX_GID_MIN:-21000}"
SANDBOX_GID_MAX="${SANDBOX_GID_MAX:-21999}"
SANDBOX_SHARES_ROOT="${SANDBOX_SHARES_ROOT:-/var/sandbox/shares}"
# Empty means "derive from the runtime user's home" (resolve_key_dir); only
# an explicit env value overrides. $HOME is NOT a safe default here: under
# sudo it is /root, which the runtime user can neither write nor read.
SANDBOX_KEY_DIR="${SANDBOX_KEY_DIR:-}"
# Under sudo, $USER is root; the invoking user (SUDO_USER) is the runtime.
# `id -un` is the last resort, not $USER: a bare `kubectl exec` (and any other
# non-login context) sets neither SUDO_USER nor USER, and under `set -u` a bare
# $USER aborts the whole script with "USER: unbound variable" before it can
# report anything useful.
GATEWAY_USER_DEFAULT="${GATEWAY_USER:-${SUDO_USER:-${USER:-$(id -un)}}}"
SSHD_DROPIN_DIR="/etc/ssh/sshd_config.d"
AUTH_KEYS_DIR="/etc/ssh/authorized_keys"

# Nothing the jail user writes may run on the gateway's later commands. Anything
# that ever runs as that user -- a converter subverted by a crafted document,
# say -- would otherwise plant a file in its home that a later SSH session reads
# before the runtime's command: ~/.bashrc (bash run by sshd as `bash -c`
# sources it), ~/.pam_environment (pam_env with user_readenv=1, Ubuntu's stock
# sshd PAM stack, so LD_PRELOAD), ~/.config/systemd/user units (pam_systemd
# starts the user manager), ~/.local Python user site-packages (the bridge's
# python3 helper). Two settings close them:
#
# - the login shell is /bin/sh: `sh -c` reads no rc file (dash, and bash in
#   POSIX mode, read $ENV only when interactive);
# - the home is root's, mode 750 with the jail user's group, so the user can
#   enter it but cannot create, rename or replace anything in it. Only
#   workspace/ is the user's, and nothing reads configuration from there.
#
# sshd's StrictModes accepts a root-owned home, the authorized key lives in
# /etc/ssh/authorized_keys, and the drop-in refuses ~/.ssh/rc. Host PAM
# configuration is left alone. A jail made before this keeps whatever its user
# put in the home until `agent create` moves it into a $SANDBOX_HOME_QUARANTINE.*
# folder.
SANDBOX_LOGIN_SHELL="/bin/sh"
SANDBOX_HOME_MODE="750"
SANDBOX_HOME_QUARANTINE=".pre-root-home"

die()  { echo "error: $*" >&2; exit 1; }
warn() { echo "warn: $*" >&2; }

validate_id() {
  [[ "$1" =~ ^[a-z][a-z0-9-]{2,31}$ ]] \
    || die "invalid identifier '$1' (must match ^[a-z][a-z0-9-]{2,31}\$)"
}

user_name_for()    { echo "oc-$1"; }
rw_group_for()     { echo "oc-wsrw-$1"; }
ro_group_for()     { echo "oc-wsro-$1"; }
sshd_dropin_for()  { echo "$SSHD_DROPIN_DIR/51-sandbox-oc-$1.conf"; }
share_dir_for()    { echo "$SANDBOX_SHARES_ROOT/$1"; }

# Privilege alone, with no other prerequisite. `check` needs this on its own:
# it probes agent artefacts through `sudo`, and an unprivileged `sudo test -d`
# fails identically to a genuinely missing directory -- so without this gate it
# reports healthy agents as broken (see cmd_check).
require_privilege() {
  if [ "$(id -u)" -ne 0 ] && ! sudo -n true 2>/dev/null; then
    die "needs root or passwordless sudo (run via 'sudo $(basename "$0") ...')"
  fi
}

require_sudo() {
  require_privilege
  command -v setfacl >/dev/null 2>&1 || die "acl not installed (apt install acl)"
}

# Resolve the sshd LISTENER, never a session child. `pkill -HUP sshd` matches on
# process name, and every forked per-session sshd child is named `sshd` too, so
# the broad signal reached live sessions and tore them down mid-run (#391).
sshd_listener_pid() {
  local pid ppid parent_comm
  if [ -r /run/sshd.pid ]; then
    pid=$(cat /run/sshd.pid 2>/dev/null || true)
    if [ -n "$pid" ] && [ -z "${pid//[0-9]/}" ] &&
      [ "$(cat "/proc/$pid/comm" 2>/dev/null || true)" = "sshd" ]; then
      printf '%s' "$pid"
      return 0
    fi
  fi
  for pid in $(pgrep -x sshd 2>/dev/null || true); do
    ppid=$(awk '/^PPid:/{print $2}' "/proc/$pid/status" 2>/dev/null || true)
    [ -n "$ppid" ] || continue
    parent_comm=$(cat "/proc/$ppid/comm" 2>/dev/null || true)
    if [ "$parent_comm" != "sshd" ]; then
      printf '%s' "$pid"
      return 0
    fi
  done
  return 1
}

reload_sshd() {
  local listener
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet ssh 2>/dev/null; then
    sudo systemctl reload ssh
    return 0
  elif command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet sshd 2>/dev/null; then
    sudo systemctl reload sshd
    return 0
  fi
  # Containers without systemd.
  listener=$(sshd_listener_pid || true)
  if [ -n "$listener" ] && sudo kill -HUP "$listener" 2>/dev/null; then
    return 0
  fi
  # Last resort: a missed reload leaves a new sandbox agent unable to
  # authenticate at all, which is worse than the collateral this avoids.
  sudo pkill -HUP sshd 2>/dev/null || true
}

allocate_uid() {
  local uid
  for (( uid=SANDBOX_UID_MIN; uid<=SANDBOX_UID_MAX; uid++ )); do
    if ! getent passwd "$uid" >/dev/null 2>&1; then echo "$uid"; return 0; fi
  done
  die "uid pool exhausted ($SANDBOX_UID_MIN..$SANDBOX_UID_MAX)"
}

allocate_gid() {
  local gid
  for (( gid=SANDBOX_GID_MIN; gid<=SANDBOX_GID_MAX; gid++ )); do
    if ! getent group "$gid" >/dev/null 2>&1; then echo "$gid"; return 0; fi
  done
  die "gid pool exhausted ($SANDBOX_GID_MIN..$SANDBOX_GID_MAX)"
}

# ── the config location, as the canon resolves it ────────────────────
#
# runtime/src/canon/config-path.ts owns the rule: the config file is `1p.json`
# in the state dir, and the config home is `~/.1p`. This is the copy that census
# cannot reach, exactly like runtime-principal.sh's canonical_path: bash, run as
# root, before any TypeScript exists. Keep the two in step, or this helper reads
# a different file from the runtime it serves.
PLAYER_ONE_CONFIG_FILENAME="1p.json"
PLAYER_ONE_STATE_DIRNAME=".1p"

# The state-dir override (PLAYER_ONE_STATE_DIR). Empty when it is not set.
resolve_state_dir_override() {
  local dir="${PLAYER_ONE_STATE_DIR:-}"
  printf '%s' "${dir%/}"
}

# The live config inside ONE directory.
config_in_dir() {
  local dir="${1%/}" config_path
  [ -n "$dir" ] || return 1
  config_path="$dir/$PLAYER_ONE_CONFIG_FILENAME"
  [ -f "$config_path" ] || return 1
  printf '%s' "$config_path"
}

# The config home under ONE home directory. This is the directory `agent create`
# CREATES: `install -d` makes the parents.
resolve_config_home() {
  local home="${1%/}"
  printf '%s' "$home/$PLAYER_ONE_STATE_DIRNAME"
}

# The live config under ONE home directory.
config_under_home() {
  local home="${1%/}"
  [ -n "$home" ] || return 1
  config_in_dir "$(resolve_config_home "$home")"
}

# ── agent ────────────────────────────────────────────────────────────

# Detect the live config path in priority order. NO hardcoded usernames: this
# script runs on every deployment (bare-metal, docker, k8s tenants) and the
# runtime user differs per host. Every location is probed through the helpers
# above.
detect_player_one_config() {
  local explicit state_dir sudo_home home found
  local matches=()
  for explicit in "${PLAYER_ONE_CONFIG_PATH:-}" "${PLAYER_ONE_CONFIG:-}"; do
    if [ -n "$explicit" ] && [ -f "$explicit" ]; then
      printf '%s' "$explicit"; return 0
    fi
  done
  state_dir=$(resolve_state_dir_override)
  if [ -n "$state_dir" ] && found=$(config_in_dir "$state_dir"); then
    printf '%s' "$found"; return 0
  fi
  # Under sudo, the invoking user IS the runtime user -- probe their home.
  if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ]; then
    sudo_home=$(getent passwd "$SUDO_USER" 2>/dev/null | cut -d: -f6)
    if [ -n "$sudo_home" ] && found=$(config_under_home "$sudo_home"); then
      printf '%s' "$found"; return 0
    fi
  fi
  # Direct-root runs (no SUDO_USER): accept a UNIQUE runtime home on this
  # host. Ambiguity (two homes with configs) falls through to $HOME.
  for home in /home/*/ /root/; do
    found=$(config_under_home "$home") && matches+=("$found")
  done
  [ "${#matches[@]}" -eq 1 ] && { printf '%s' "${matches[0]}"; return 0; }
  # Fall back to current user's home
  config_under_home "$HOME"
}

# Resolve the runtime user's HOME -- the anchor for sandbox-keys and the
# identityFile/workspace paths written to the config. Under sudo $HOME
# is /root, so it must never be used directly: keys written there are
# unreadable by the runtime (live failure shape: ssh-keygen "Saving key
# ... Permission denied" during provisioning). Priority: SUDO_USER's home,
# then the config owner's passwd home, then a config grandparent when it really
# is a config-home directory, then $HOME. Optional $1: an
# already-known config path, consulted before re-running detection.
resolve_gateway_home() {
  local cfg="${1:-}"
  if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != "root" ]; then
    local sudo_home; sudo_home=$(getent passwd "$SUDO_USER" 2>/dev/null | cut -d: -f6)
    if [ -n "$sudo_home" ] && [ -d "$sudo_home" ]; then echo "$sudo_home"; return 0; fi
  fi
  [ -n "$cfg" ] && [ -f "$cfg" ] || cfg=$(detect_player_one_config 2>/dev/null || true)
  if [ -n "$cfg" ] && [ -f "$cfg" ]; then
    local cfg_owner cfg_owner_home cfg_parent
    cfg_owner=$(stat -c %U "$cfg" 2>/dev/null || true)
    cfg_owner_home=$(getent passwd "$cfg_owner" 2>/dev/null | cut -d: -f6)
    if [ -n "$cfg_owner_home" ] && [ -d "$cfg_owner_home" ]; then
      echo "$cfg_owner_home"; return 0
    fi
    cfg_parent=$(dirname "$cfg")
    case "$(basename "$cfg_parent")" in
      "$PLAYER_ONE_STATE_DIRNAME") dirname "$cfg_parent"; return 0 ;;
    esac
  fi
  echo "$HOME"
}

# Key dir: explicit SANDBOX_KEY_DIR env override wins; otherwise derive from the
# runtime user's config home. Optional $1: known config path.
resolve_key_dir() {
  if [ -n "$SANDBOX_KEY_DIR" ]; then echo "$SANDBOX_KEY_DIR"; return 0; fi
  echo "$(resolve_config_home "$(resolve_gateway_home "${1:-}")")/sandbox-keys"
}

# The sshd drop-in this script installs for one agent, on stdout. A function
# rather than an inline heredoc so the WRITE and the fast-path COMPARISON below
# cannot drift apart: a policy changed in one place and not the other would
# either skip an agent that needs the new policy or rewrite every agent forever.
# runtime-principal.sh's ensure_sshd_policy already works this way.
sandbox_sshd_policy() {
  local user="$1"
  cat <<EOF
Match User $user
    AuthorizedKeysFile $AUTH_KEYS_DIR/%u
    X11Forwarding no
    AllowTcpForwarding no
    AllowAgentForwarding no
    PermitTunnel no
    PermitUserRC no
    PasswordAuthentication no
    KbdInteractiveAuthentication no
EOF
}

# A directory that exists with exactly this owner:group:mode. Anything else --
# absent, wrong owner, wrong mode, or a stat this process may not make -- is a
# "no", so an unprivileged caller falls through to the full path rather than
# skipping on an answer it could not obtain.
_dir_is() {
  local format="$1" dir="$2" want="$3" observed
  observed=$(stat -c "$format" -- "$dir" 2>/dev/null) || return 1
  [ "$observed" = "$want" ] || return 1
}

# A quarantine folder is sound when it is a real directory, not a link, that
# root owns at 700: the jail user cannot have made one, read it or put anything
# in it. Anything else at a quarantine's name was planted, and root must not
# follow it.
quarantine_is_sound() {
  local dir="$1"
  [ -d "$dir" ] && [ ! -L "$dir" ] && _dir_is '%u:%g:%a' "$dir" "0:0:700"
}

# Is this home entry a quarantine folder's name? `.pre-root-home` is what the
# first migrations made; each run since makes `.pre-root-home.<random>`.
is_quarantine_name() {
  case "$1" in
    "$SANDBOX_HOME_QUARANTINE" | "$SANDBOX_HOME_QUARANTINE".*) return 0 ;;
    *) return 1 ;;
  esac
}

# True when a jail home holds nothing but its workspace and sound quarantines,
# which is what a finished migration leaves. A migration interrupted after the
# home became root's but before every entry was moved answers no here, so the
# next `agent create` finishes it instead of taking the home as done.
home_holds_only_jail_entries() {
  local home_dir="$1" entry name
  for entry in "$home_dir"/* "$home_dir"/.[!.]* "$home_dir"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name="${entry##*/}"
    [ "$name" = "workspace" ] && continue
    is_quarantine_name "$name" && quarantine_is_sound "$entry" && continue
    return 1
  done
}

# Moves everything in a jail home but its workspace and sound quarantines into
# a fresh root-only folder in that home, where the jail user can no longer read,
# change or be served it: a home the user owned until now may hold an rc file, a
# ~/.pam_environment, user systemd units or a Python user site its user
# planted. A workspace that is not a real directory (a planted link) goes too,
# so the chown that follows cannot be pointed elsewhere, and so does anything
# planted at a quarantine's name. Kept rather than deleted, for whoever looks
# into it; the folders are the operator's to clear, and may hold links the jail
# user planted (see docs/technical/subsystems/sandbox.md).
#
# Runs after the home has become root's and the user's processes are gone, so
# the user can no longer add, rename or swap anything in the home while this
# runs. Nothing here deletes or follows what the user may have planted before
# that. Each entry is renamed into the folder with `mv -T`: one rename, which
# nothing still writing inside a planted directory can block (an rm -rf of one
# could be stalled for ever), and which moves a link itself, never what it
# points at, nor into a directory a link names. The folder is made by mktemp,
# which creates a new name exclusively as root at mode 700.
quarantine_home_entries() {
  local home_dir="$1" entry name quarantine=""
  for entry in "$home_dir"/* "$home_dir"/.[!.]* "$home_dir"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    name="${entry##*/}"
    if [ "$name" = "workspace" ] && [ -d "$entry" ] && [ ! -L "$entry" ]; then
      continue
    fi
    if is_quarantine_name "$name" && quarantine_is_sound "$entry"; then
      continue
    fi
    if [ -z "$quarantine" ]; then
      quarantine=$(sudo mktemp -d -- "$home_dir/$SANDBOX_HOME_QUARANTINE.XXXXXXXX")
      sudo chown -h root:root -- "$quarantine"
    fi
    sudo mv -T -- "$entry" "$quarantine/$name"
  done
}

# Is this agent ALREADY provisioned, exactly as `agent create` would leave it?
#
# The boot sweep re-runs `agent create` for every sandboxed agent on every boot,
# because the k8s container overlay is wiped on every pod roll: the oc-<id> user,
# its home, its /etc/ssh/authorized_keys entry and its sshd drop-in all vanish
# while the PVC keeps the agent's config and its identity key. Without the sweep
# the agent's SSH jail is dead until someone notices (#669, hardening audit HIGH
# #1). The re-run stays; what goes is paying for it when nothing has changed.
#
# Every artefact checked here EXCEPT the key pair is overlay-side, and that is
# the whole safety argument. The key pair survives a roll, so a check that read
# only PVC state would call a freshly-rolled pod "provisioned" and leave a dead
# jail behind every roll. It is included only as a necessary condition -- one
# more way to answer "no" -- never as evidence of anything.
#
# Content, not just presence: authorized_keys must BE the current public key and
# the drop-in must BE the policy this build writes, so a rotated key or a policy
# changed in a new image re-provisions instead of being skipped over.
#
# Every artefact create writes is checked, including the two directories whose
# MODE it repairs on every run (the runtime key dir and /etc/ssh/authorized_keys)
# -- otherwise a jail that is intact but a key dir that is world-readable would
# be skipped over for ever.
#
# Any doubt answers 1 and the full idempotent path runs. `repair` reaches
# `agent create` only for the six findings cmd_check raises -- drop-in,
# authorized_keys, home and workspace missing, a login shell other than
# SANDBOX_LOGIN_SHELL and a home that is not root's -- and each of those is a
# "no" here, so repair fixes exactly what check reports.
sandbox_agent_provisioned() {
  local agent_id="$1" user="$2" home_dir="$3" workspace="$4" key_dir="$5" sshd_cfg="$6" \
    policy="$7" gw_user="$8"
  local uid gid

  getent passwd "$user" >/dev/null 2>&1 || return 1
  [ "$(getent passwd "$user" | cut -d: -f7)" = "$SANDBOX_LOGIN_SHELL" ] || return 1
  uid=$(id -u "$user" 2>/dev/null) || return 1
  gid=$(id -g "$user" 2>/dev/null) || return 1

  _dir_is '%u:%g:%a' "$home_dir" "0:$gid:$SANDBOX_HOME_MODE" || return 1
  home_holds_only_jail_entries "$home_dir" || return 1
  _dir_is '%u:%g:%a' "$workspace" "$uid:$gid:700" || return 1

  _dir_is '%U:%G:%a' "$key_dir" "$gw_user:$gw_user:700" || return 1
  [ -f "$key_dir/$agent_id" ] || return 1
  [ -f "$key_dir/$agent_id.pub" ] || return 1

  _dir_is '%U:%G:%a' "$AUTH_KEYS_DIR" "root:root:755" || return 1
  [ -f "$AUTH_KEYS_DIR/$user" ] || return 1
  cmp -s "$key_dir/$agent_id.pub" "$AUTH_KEYS_DIR/$user" || return 1

  [ -f "$sshd_cfg" ] || return 1
  printf '%s\n' "$policy" | cmp -s - "$sshd_cfg" || return 1
}

# The answer `agent create` gives its caller, from both its paths. Shared so the
# fast path cannot report a different shape from the full one.
_emit_created_agent() {
  local agent_id="$1" make_admin="$2"
  local info; info=$(_emit_agent_info "$agent_id")
  python3 -c '
import json, sys
info = json.loads(sys.argv[1])
info["admin"] = sys.argv[2] == "1"
info["configStatus"] = sys.argv[3]
print(json.dumps(info, indent=2))
' "$info" "$make_admin" "owned-by-runtime"
}

cmd_agent_create() {
  local agent_id="$1"; shift
  validate_id "$agent_id"
  require_sudo

  local make_admin=0
  local config_path=""

  while [ $# -gt 0 ]; do
    case "$1" in
      --admin)         make_admin=1; shift ;;
      # Accepted no-ops. Registration moved into the plugin, which writes the
      # config file itself, so the display name, emoji and tool profile are
      # no longer this script's business. The plugin still SENDS them, and a
      # host running an older script still USES them, so both directions keep
      # working only if we swallow them here rather than reject them.
      --no-register)   shift ;;
      --name)          shift 2 ;;
      --emoji)         shift 2 ;;
      --tool-profile)  shift 2 ;;
      --config)        config_path="$2"; shift 2 ;;
      *) die "unknown flag: $1" ;;
    esac
  done

  local user; user=$(user_name_for "$agent_id")
  local home_dir="/home/$user"
  local workspace="$home_dir/workspace"
  local sshd_cfg; sshd_cfg=$(sshd_dropin_for "$agent_id")

  # Resolve the runtime's key directory via the shared helper (SUDO_USER's
  # home first). An explicit legacy --config is only a read-only path hint.
  local key_dir; key_dir=$(resolve_key_dir "$config_path")
  # The key's OWNER is the owner of the resolved runtime home -- NOT
  # `${SUDO_USER:-$USER}`: on a direct-root run that is root, and the
  # `install -d -o` below would re-chown the runtime's EXISTING key dir
  # to root, locking the runtime out of every identity key it has.
  local gw_home; gw_home=$(resolve_gateway_home "$config_path")
  local gw_user; gw_user=$(stat -c %U "$gw_home")
  local policy; policy=$(sandbox_sshd_policy "$user")

  # Fast path: nothing to do. The boot sweep calls this once per sandboxed agent
  # on every boot and, without this, paid five `sudo install`s, a drop-in
  # rewrite, a full `sshd -t` config parse and an sshd reload per agent even
  # when every artefact was already correct (#669: ~4.5s per call on a live
  # tenant, serial, inside the boot window). `--admin` is deliberately excluded:
  # its sudoers rule is overlay-side too and is not checked above, and the boot
  # sweep never passes it.
  if [ "$make_admin" -eq 0 ] \
    && sandbox_agent_provisioned "$agent_id" "$user" "$home_dir" "$workspace" \
      "$key_dir" "$sshd_cfg" "$policy" "$gw_user"; then
    _emit_created_agent "$agent_id" "$make_admin"
    return 0
  fi

  # Past the fast path every step below is idempotent, and none of them
  # early-returns. This guarantees
  # that `repair` can fix any single missing artifact regardless of
  # which other artifacts happen to exist.

  # 1. User. `-p '*'` sets the shadow password field to `*` (a valid,
  # disabled entry -- no password can ever authenticate) rather than
  # useradd's default `!` (LOCKED). This matters where sshd runs with
  # `UsePAM no` (the runtime container's /etc/ssh/sshd_config.d/50-sandbox.conf):
  # without PAM, sshd does its own account-validity check and treats a
  # `!`-locked account as an "invalid user", rejecting even pubkey auth
  # ("userauth_pubkey: disabled because of invalid user"). `*` is the standard
  # key-only service-account convention; pubkey auth is unaffected on hosts
  # where PAM is enabled (bare-metal), so this is safe cross-platform.
  if ! getent passwd "$user" >/dev/null 2>&1; then
    local uid; uid=$(allocate_uid)
    sudo useradd -u "$uid" -s "$SANDBOX_LOGIN_SHELL" -d "$home_dir" -M -p '*' "$user"
  fi
  # A jail made before the login shell changed keeps bash until this runs.
  if [ "$(getent passwd "$user" | cut -d: -f7)" != "$SANDBOX_LOGIN_SHELL" ]; then
    sudo usermod -s "$SANDBOX_LOGIN_SHELL" "$user"
  fi
  local uid; uid=$(id -u "$user")
  local gid; gid=$(id -g "$user")

  # 2. Home, root's (see SANDBOX_HOME_MODE), and the user's own workspace in it.
  sudo install -d -m "$SANDBOX_HOME_MODE" -o root -g "$user" "$home_dir"
  # A jail runs nothing long-lived of its own; a process still running as its
  # user is a payload that could keep writing in what it planted. None found is fine.
  sudo pkill -KILL -u "$user" || true
  quarantine_home_entries "$home_dir"
  sudo install -d -m 700 -o "$user" -g "$user" "$workspace"

  # 3. SSH key on runtime side -- lives in the runtime user's home,
  # owned by the runtime user ($gw_user, resolved above) so they can
  # read it.
  sudo install -d -m 700 -o "$gw_user" -g "$gw_user" "$key_dir"
  if [ ! -f "$key_dir/$agent_id" ]; then
    sudo -u "$gw_user" ssh-keygen -t ed25519 -N "" -f "$key_dir/$agent_id" -C "$user" -q
  fi
  sudo install -d -m 755 -o root -g root "$AUTH_KEYS_DIR"
  sudo install -m 644 -o root -g root \
    "$key_dir/$agent_id.pub" "$AUTH_KEYS_DIR/$user"

  # 4. sshd drop-in (lock down forwarding)
  printf '%s\n' "$policy" | sudo tee "$sshd_cfg" >/dev/null
  if ! sudo sshd -t 2>/dev/null; then
    sudo rm -f "$sshd_cfg"
    die "sshd config validation failed; rolled back"
  fi
  reload_sshd

  # Optional: grant admin rights (sudoers rule to run sandbox-agent)
  if [ "$make_admin" -eq 1 ]; then
    cmd_admin_enable "$agent_id" >/dev/null
  fi

  # Emit the full picture. Registration is deliberately absent: the plugin or
  # runtime commits it under the shared config transaction before/after this OS
  # provisioning step as appropriate for the caller's rollback protocol.
  _emit_created_agent "$agent_id" "$make_admin"
}

cmd_agent_delete() {
  local agent_id="$1"; shift || true
  validate_id "$agent_id"
  require_sudo

  while [ $# -gt 0 ]; do
    case "$1" in
      --no-unregister) shift ;;
      --config)        warn "--config is ignored; agent registration is owned by Player One"
                       shift 2 ;;
      *) die "unknown flag: $1" ;;
    esac
  done

  local user; user=$(user_name_for "$agent_id")
  local home_dir="/home/$user"
  local sshd_cfg; sshd_cfg=$(sshd_dropin_for "$agent_id")

  # Also revoke admin rights if present (idempotent)
  cmd_admin_disable "$agent_id" >/dev/null 2>&1 || true

  if [ -f "$sshd_cfg" ]; then
    sudo rm -f "$sshd_cfg"
    sudo sshd -t && reload_sshd
  fi
  sudo rm -f "$AUTH_KEYS_DIR/$user"

  if getent passwd "$user" >/dev/null 2>&1; then
    sudo userdel "$user" 2>/dev/null || true
  fi
  sudo rm -rf "$home_dir"
  # Remove from the resolved sandbox-keys dir, plus the under-sudo $HOME
  # locations (/root) where script versions could mint stray keys.
  local del_key_dir; del_key_dir=$(resolve_key_dir)
  sudo rm -f "$del_key_dir/$agent_id" "$del_key_dir/$agent_id.pub"
  local stray_home="$HOME/$PLAYER_ONE_STATE_DIRNAME"
  sudo rm -f "$stray_home/sandbox-keys/$agent_id" "$stray_home/sandbox-keys/$agent_id.pub" 2>/dev/null || true

  printf '{"agentId":"%s","user":"%s","deleted":true,"configStatus":"%s"}\n' \
    "$agent_id" "$user" "owned-by-runtime"
}

cmd_agent_list() {
  local first=1
  printf "["
  while IFS=: read -r name _ uid _ _ home _; do
    if [ "$uid" -ge "$SANDBOX_UID_MIN" ] && [ "$uid" -le "$SANDBOX_UID_MAX" ] \
       && [[ "$name" == oc-* ]] && [[ "$name" != oc-ws* ]]; then
      [ "$first" -eq 0 ] && printf ","
      local agent_id="${name#oc-}"
      printf '{"agentId":"%s","user":"%s","uid":%s,"home":"%s"}' \
        "$agent_id" "$name" "$uid" "$home"
      first=0
    fi
  done < <(getent passwd)
  printf "]\n"
}

_emit_agent_info() {
  local agent_id="$1"
  local user; user=$(user_name_for "$agent_id")
  local row; row=$(getent passwd "$user" 2>/dev/null || echo "")
  if [ -z "$row" ]; then
    echo "{\"agentId\":\"$agent_id\",\"present\":false}"; return 0
  fi
  local uid; uid=$(echo "$row" | cut -d: -f3)
  local sshd_cfg; sshd_cfg=$(sshd_dropin_for "$agent_id")

  # Resolve the true key dir (runtime user's home, not root's under sudo).
  local key_dir; key_dir=$(resolve_key_dir)

  local rw_shares=() ro_shares=()
  for grp in $(id -Gn "$user" 2>/dev/null || true); do
    case "$grp" in
      oc-wsrw-*) rw_shares+=("${grp#oc-wsrw-}") ;;
      oc-wsro-*) ro_shares+=("${grp#oc-wsro-}") ;;
    esac
  done
  local rw_json="[]" ro_json="[]"
  [ "${#rw_shares[@]}" -gt 0 ] && { rw_json=$(printf '"%s",' "${rw_shares[@]}"); rw_json="[${rw_json%,}]"; }
  [ "${#ro_shares[@]}" -gt 0 ] && { ro_json=$(printf '"%s",' "${ro_shares[@]}"); ro_json="[${ro_json%,}]"; }

  cat <<EOF
{
  "agentId": "$agent_id",
  "user": "$user",
  "uid": $uid,
  "home": "/home/$user",
  "workspace": "/home/$user/workspace",
  "identityFile": "$key_dir/$agent_id",
  "sshTarget": "$user@localhost:22",
  "sshdConfigPresent": $([ -f "$sshd_cfg" ] && echo true || echo false),
  "shares": { "rw": $rw_json, "ro": $ro_json },
  "present": true
}
EOF
}

cmd_agent_info() { validate_id "$1"; _emit_agent_info "$1"; }

# ── share ────────────────────────────────────────────────────────────

cmd_share_create() {
  local name="$1"
  validate_id "$name"
  require_sudo

  local rw_grp; rw_grp=$(rw_group_for "$name")
  local ro_grp; ro_grp=$(ro_group_for "$name")
  local share_dir; share_dir=$(share_dir_for "$name")

  if ! getent group "$rw_grp" >/dev/null 2>&1; then
    local gid; gid=$(allocate_gid); sudo groupadd -g "$gid" "$rw_grp"
  fi
  if ! getent group "$ro_grp" >/dev/null 2>&1; then
    local gid; gid=$(allocate_gid); sudo groupadd -g "$gid" "$ro_grp"
  fi
  local rw_gid; rw_gid=$(getent group "$rw_grp" | cut -d: -f3)
  local ro_gid; ro_gid=$(getent group "$ro_grp" | cut -d: -f3)

  sudo install -d -m 755 -o root -g root "$SANDBOX_SHARES_ROOT"
  if [ ! -d "$share_dir" ]; then
    sudo install -d -m 2770 -o root -g "$rw_gid" "$share_dir"
  else
    sudo chown "root:$rw_gid" "$share_dir"
    sudo chmod 2770 "$share_dir"
  fi

  # -P: a physical walk, which never follows a link a share member planted in
  # the share to apply these ACLs outside it (A5 review, round 4, N2).
  sudo setfacl -R -P -m    "g:$ro_gid:rX" "$share_dir"
  sudo setfacl -R -P -d -m "g:$ro_gid:rX" "$share_dir"
  sudo setfacl -R -P -d -m "g:$rw_gid:rwX" "$share_dir"

  _emit_share_info "$name"
}

cmd_share_delete() {
  local name="$1"
  validate_id "$name"
  require_sudo

  local rw_grp; rw_grp=$(rw_group_for "$name")
  local ro_grp; ro_grp=$(ro_group_for "$name")
  local share_dir; share_dir=$(share_dir_for "$name")

  sudo rm -rf "$share_dir"
  getent group "$rw_grp" >/dev/null 2>&1 && sudo groupdel "$rw_grp"
  getent group "$ro_grp" >/dev/null 2>&1 && sudo groupdel "$ro_grp"

  echo "{\"share\":\"$name\",\"deleted\":true}"
}

cmd_share_list() {
  local first=1
  printf "["
  while IFS=: read -r grp _ gid _; do
    if [[ "$grp" == oc-wsrw-* ]] && [ "$gid" -ge "$SANDBOX_GID_MIN" ] && [ "$gid" -le "$SANDBOX_GID_MAX" ]; then
      local name="${grp#oc-wsrw-}"
      [ "$first" -eq 0 ] && printf ","
      _emit_share_row "$name"
      first=0
    fi
  done < <(getent group)
  printf "]\n"
}

_emit_share_row() {
  local name="$1"
  local rw_grp; rw_grp=$(rw_group_for "$name")
  local ro_grp; ro_grp=$(ro_group_for "$name")
  local rw_members; rw_members=$(getent group "$rw_grp" 2>/dev/null | cut -d: -f4)
  local ro_members; ro_members=$(getent group "$ro_grp" 2>/dev/null | cut -d: -f4)
  local rw_json ro_json
  rw_json=$(_members_to_agents_json "$rw_members")
  ro_json=$(_members_to_agents_json "$ro_members")
  local share_dir; share_dir=$(share_dir_for "$name")
  printf '{"name":"%s","dir":"%s","present":%s,"rwAgents":%s,"roAgents":%s}' \
    "$name" "$share_dir" "$([ -d "$share_dir" ] && echo true || echo false)" "$rw_json" "$ro_json"
}

_members_to_agents_json() {
  local csv="$1"
  [ -z "$csv" ] && { echo "[]"; return; }
  local out="["; local first=1
  IFS=',' read -ra arr <<< "$csv"
  for m in "${arr[@]}"; do
    [[ "$m" == oc-* ]] || continue
    [ "$first" -eq 0 ] && out+=","
    out+="\"${m#oc-}\""; first=0
  done
  out+="]"; echo "$out"
}

_emit_share_info() { _emit_share_row "$1"; echo; }
cmd_share_info()   { validate_id "$1"; _emit_share_info "$1"; }

cmd_share_grant() {
  local name="$1" agent_id="$2" mode="$3"
  validate_id "$name"; validate_id "$agent_id"
  [ "$mode" = "rw" ] || [ "$mode" = "ro" ] || die "mode must be rw or ro"
  require_sudo

  local user; user=$(user_name_for "$agent_id")
  getent passwd "$user" >/dev/null 2>&1 || die "agent '$agent_id' not found"
  local rw_grp; rw_grp=$(rw_group_for "$name")
  local ro_grp; ro_grp=$(ro_group_for "$name")
  getent group "$rw_grp" >/dev/null 2>&1 || die "share '$name' not found"

  local target_grp other_grp
  if [ "$mode" = "rw" ]; then target_grp="$rw_grp"; other_grp="$ro_grp"
  else                        target_grp="$ro_grp"; other_grp="$rw_grp"; fi

  if id -Gn "$user" | tr ' ' '\n' | grep -qx "$other_grp"; then
    sudo gpasswd -d "$user" "$other_grp" >/dev/null 2>&1 || true
  fi
  sudo gpasswd -a "$user" "$target_grp" >/dev/null

  echo "{\"share\":\"$name\",\"agentId\":\"$agent_id\",\"mode\":\"$mode\",\"granted\":true}"
}

cmd_share_revoke() {
  local name="$1" agent_id="$2"
  validate_id "$name"; validate_id "$agent_id"
  require_sudo

  local user; user=$(user_name_for "$agent_id")
  sudo gpasswd -d "$user" "$(rw_group_for "$name")" >/dev/null 2>&1 || true
  sudo gpasswd -d "$user" "$(ro_group_for "$name")" >/dev/null 2>&1 || true

  echo "{\"share\":\"$name\",\"agentId\":\"$agent_id\",\"revoked\":true}"
}

# ── pkg (apt wrapper, with validated names) ──────────────────────────

validate_pkg_name() {
  # Debian package names: lowercase letters, digits, '+', '-', '.'
  # Must start with an alphanumeric. Bounded length prevents abuse.
  [[ "$1" =~ ^[a-z0-9][a-z0-9+.-]{1,63}$ ]] \
    || die "invalid package name '$1'"
}

cmd_pkg_update() {
  require_sudo
  sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq
  echo "{\"updated\":true}"
}

cmd_pkg_install() {
  [ $# -ge 1 ] || die "usage: pkg install <package>..."
  require_sudo
  local pkg
  for pkg in "$@"; do validate_pkg_name "$pkg"; done
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$@" >/dev/null
  local body; body=$(printf '"%s",' "$@"); body="[${body%,}]"
  echo "{\"installed\":$body}"
}

cmd_pkg_remove() {
  [ $# -ge 1 ] || die "usage: pkg remove <package>..."
  require_sudo
  local pkg
  for pkg in "$@"; do validate_pkg_name "$pkg"; done
  sudo DEBIAN_FRONTEND=noninteractive apt-get remove -y -qq "$@" >/dev/null
  local body; body=$(printf '"%s",' "$@"); body="[${body%,}]"
  echo "{\"removed\":$body}"
}

# ── admin (grant/revoke sudoers for the main agent to run this CLI) ──

cmd_admin_enable() {
  local agent_id="$1"
  validate_id "$agent_id"
  require_sudo
  local user; user=$(user_name_for "$agent_id")
  getent passwd "$user" >/dev/null 2>&1 || die "agent '$agent_id' not found (create it first)"

  local rule="/etc/sudoers.d/52-sandbox-admin-$user"
  local self; self=$(readlink -f "$0" 2>/dev/null || echo "/usr/local/bin/sandbox-agent")
  sudo tee "$rule" >/dev/null <<EOF
# Admin agent sandbox management (sandbox-agent CLI + apt via the same)
Defaults:$user env_keep += "DEBIAN_FRONTEND"
$user ALL=(root) NOPASSWD: $self
EOF
  sudo chmod 440 "$rule"
  if ! sudo visudo -cf "$rule" >/dev/null; then
    sudo rm -f "$rule"
    die "sudoers validation failed; rolled back"
  fi
  echo "{\"agentId\":\"$agent_id\",\"user\":\"$user\",\"adminEnabled\":true,\"sudoersFile\":\"$rule\"}"
}

cmd_admin_disable() {
  local agent_id="$1"
  validate_id "$agent_id"
  require_sudo
  local user; user=$(user_name_for "$agent_id")
  sudo rm -f "/etc/sudoers.d/52-sandbox-admin-$user"
  echo "{\"agentId\":\"$agent_id\",\"adminEnabled\":false}"
}

# ── check ────────────────────────────────────────────────────────────

_issue() {
  python3 - "$1" "$2" "$3" "$4" "$5" <<'PY'
import json
import sys

severity, issue_type, resource, problem, fixable = sys.argv[1:6]
print(json.dumps({
    "severity": severity,
    "type": issue_type,
    "resource": resource,
    "problem": problem,
    "fixable": fixable == "true",
}, separators=(",", ":")))
PY
}

# Resolve one agent's effective SSH identity requirement as JSON. Agent files
# live under the canonical state root, which may differ from dirname(cfg) when
# the gateway-home config is a symlink into /data/state. The state root comes
# from the override. Status is one of required, skip, or config.
agent_sandbox_identity_status() {
  local cfg="$1" agent_id="$2" fallback_key_dir="$3" gateway_home="$4"
  local state_override; state_override=$(resolve_state_dir_override)
  python3 - "$cfg" "$agent_id" "$state_override" "$fallback_key_dir" "$gateway_home" 2>/dev/null <<'PY' \
    || printf '%s\n' '{"status":"config","value":"unable to inspect sandbox configuration"}'
import json
import re
import sys
from pathlib import Path

config_path, agent_id, state_override, fallback_key_dir, gateway_home = sys.argv[1:6]

AGENT_KEYS = {
    "id", "default", "name", "workspace", "agentDir", "model",
    "thinkingDefault", "reasoningDefault", "fastModeDefault", "skills",
    "memorySearch", "humanDelay", "sentry", "heartbeat", "identity",
    "groupChat", "subagents", "sandbox", "params", "tools", "runtime",
    "emoji",
}
SANDBOX_KEYS = {
    "mode", "backend", "workspaceAccess", "sessionToolsVisibility", "scope",
    "perSession", "workspaceRoot", "docker", "ssh", "browser", "prune",
}
SSH_KEYS = {
    "target", "command", "workspaceRoot", "strictHostKeyChecking",
    "updateHostKeys", "identityFile", "certificateFile", "knownHostsFile",
    "identityData", "certificateData", "knownHostsData",
}

def emit(status, value=""):
    print(json.dumps({"status": status, "value": value}, separators=(",", ":")))
    raise SystemExit(0)

def clean_issue(message):
    return " ".join(str(message).split())

def load_json(path):
    try:
        with path.open(encoding="utf-8") as handle:
            return json.load(handle), None
    except Exception as error:
        return None, clean_issue(error)

def normalize_agent_id(value):
    trimmed = str(value or "").strip()
    if not trimmed:
        return "main"
    if re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", trimmed, re.IGNORECASE):
        return trimmed.lower()
    normalized = re.sub(r"[^a-z0-9_-]+", "-", trimmed.lower())
    return normalized.lstrip("-").rstrip("-")[:64] or "main"

def validate_secret_input(value, label):
    if isinstance(value, str):
        return
    if not isinstance(value, dict):
        emit("config", f"{label} must be a string or secret reference")
    if set(value) != {"source", "provider", "id"}:
        emit("config", f"{label} has an invalid secret reference")
    if value.get("source") not in {"env", "file", "exec", "vault"}:
        emit("config", f"{label} has an invalid secret source")
    if not all(isinstance(value.get(key), str) and value.get(key) for key in ("provider", "id")):
        emit("config", f"{label} has an invalid secret reference")
    source, provider, ref_id = value["source"], value["provider"], value["id"]
    if not re.fullmatch(r"[a-z][a-z0-9_-]{0,63}", provider):
        emit("config", f"{label} has an invalid secret provider")
    if source == "env" and not re.fullmatch(r"[A-Z][A-Z0-9_]{0,127}", ref_id):
        emit("config", f"{label} has an invalid environment secret id")
    if source == "file":
        segments = ref_id[1:].split("/") if ref_id.startswith("/") else []
        valid_file_id = ref_id == "value" or bool(segments) and all(
            re.fullmatch(r"(?:[^~]|~0|~1)*", segment) for segment in segments
        )
        if not valid_file_id:
            emit("config", f"{label} has an invalid file secret id")
    if source == "exec":
        valid_exec_id = bool(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}", ref_id))
        if not valid_exec_id or any(segment in {".", ".."} for segment in ref_id.split("/")):
            emit("config", f"{label} has an invalid exec secret id")
    if source == "vault" and (provider != "player-one" or not 1 <= len(ref_id.strip()) <= 128):
        emit("config", f"{label} has an invalid Vault secret reference")

def validate_ssh(value, label):
    if value is None:
        return {}
    if not isinstance(value, dict):
        emit("config", f"{label} must be an object")
    unknown = sorted(set(value) - SSH_KEYS)
    if unknown:
        emit("config", f"{label} has unrecognised fields: {', '.join(unknown)}")
    for key in ("target", "command", "workspaceRoot", "identityFile", "certificateFile", "knownHostsFile"):
        if key in value and (not isinstance(value[key], str) or not value[key]):
            emit("config", f"{label}.{key} must be a non-empty string")
    for key in ("strictHostKeyChecking", "updateHostKeys"):
        if key in value and not isinstance(value[key], bool):
            emit("config", f"{label}.{key} must be a boolean")
    for key in ("identityData", "certificateData", "knownHostsData"):
        if key in value:
            validate_secret_input(value[key], f"{label}.{key}")
    return value

def validate_sandbox(value, label):
    if value is None:
        return {}
    if not isinstance(value, dict):
        emit("config", f"{label} must be an object")
    unknown = sorted(set(value) - SANDBOX_KEYS)
    if unknown:
        emit("config", f"{label} has unrecognised fields: {', '.join(unknown)}")
    allowed = {
        "mode": {"off", "non-main", "all"},
        "workspaceAccess": {"none", "ro", "rw"},
        "sessionToolsVisibility": {"spawned", "all"},
        "scope": {"session", "agent", "shared"},
    }
    for key, values in allowed.items():
        if key in value and (not isinstance(value[key], str) or value[key] not in values):
            emit("config", f"{label}.{key} has an invalid value")
    if "backend" in value and (not isinstance(value["backend"], str) or not value["backend"].strip()):
        emit("config", f"{label}.backend must be a non-empty string")
    if "perSession" in value and not isinstance(value["perSession"], bool):
        emit("config", f"{label}.perSession must be a boolean")
    if "workspaceRoot" in value and not isinstance(value["workspaceRoot"], str):
        emit("config", f"{label}.workspaceRoot must be a string")
    for key in ("docker", "browser", "prune"):
        if key in value and value[key] is not None and not isinstance(value[key], dict):
            emit("config", f"{label}.{key} must be an object")
    validate_ssh(value.get("ssh"), f"{label}.ssh")
    return value

def validate_agent(value, label):
    if not isinstance(value, dict):
        emit("config", f"{label} must be an object")
    unknown = sorted(set(value) - AGENT_KEYS)
    if unknown:
        emit("config", f"{label} has unrecognised fields: {', '.join(unknown)}")
    if not isinstance(value.get("id"), str):
        emit("config", f"{label}.id must be a string")
    validate_sandbox(value.get("sandbox"), f"{label}.sandbox")
    return value

def expand_gateway_home(value, label):
    if value == "~" or value.startswith("~/") or value.startswith("~\\"):
        if not gateway_home:
            emit("config", f"cannot resolve {label} {value} without the gateway user's home")
        if value == "~":
            return gateway_home
        if value.startswith("~/"):
            return f"{gateway_home.rstrip('/')}/{value[2:]}"
        return f"{gateway_home}{value[1:]}"
    return value

cfg_path = Path(config_path)
if not config_path or not cfg_path.is_file():
    emit("config", f"1p config is missing at {config_path or '<unset>'}")
cfg, cfg_error = load_json(cfg_path)
if cfg_error:
    emit("config", f"1p config is unreadable: {cfg_error}")
if not isinstance(cfg, dict):
    emit("config", "1p config is not an object")

roots = []
if state_override.strip():
    state_root = expand_gateway_home(state_override.strip(), "PLAYER_ONE_STATE_DIR")
    if not Path(state_root).is_absolute():
        emit("config", "PLAYER_ONE_STATE_DIR is relative and cannot be checked reliably")
    roots.append(Path(state_root))
else:
    try:
        roots.append(cfg_path.resolve(strict=True).parent)
    except Exception:
        pass
    roots.append(cfg_path.parent)

agent_file = None
seen = set()
for root in roots:
    candidate = root / "agents" / agent_id / "agent.json"
    marker = str(candidate)
    if marker in seen:
        continue
    seen.add(marker)
    if candidate.is_file():
        agent_file = candidate
        break

agent = None
if agent_file is not None:
    stored, stored_error = load_json(agent_file)
    if stored_error:
        emit("config", f"per-agent config is unreadable at {agent_file}: {stored_error}")
    if not isinstance(stored, dict) or "agent" not in stored:
        emit("config", f"per-agent config is missing the agent field at {agent_file}")
    agent = validate_agent(stored["agent"], f"per-agent config at {agent_file}")
    if normalize_agent_id(agent.get("id")) != normalize_agent_id(agent_id):
        emit("config", f"per-agent config id does not match directory agent {agent_id} at {agent_file}")

agents = cfg.get("agents", {})
if not isinstance(agents, dict):
    emit("config", "1p config agents field must be an object")
if agent is None:
    inline_list = agents.get("list", [])
    if not isinstance(inline_list, list):
        emit("config", "1p config agents.list must be an array")
    for inline in inline_list:
        if isinstance(inline, dict) and normalize_agent_id(inline.get("id")) == normalize_agent_id(agent_id):
            agent = validate_agent(inline, f"inline agent {agent_id}")
            break
if agent is None:
    emit("config", f"no file-backed or inline config record found for agent {agent_id}")

defaults = agents.get("defaults", {})
if not isinstance(defaults, dict):
    emit("config", "1p config agents.defaults must be an object")
global_sandbox = validate_sandbox(defaults.get("sandbox"), "agents.defaults.sandbox")
agent_sandbox = validate_sandbox(agent.get("sandbox"), f"agent {agent_id}.sandbox")

backend = str(agent_sandbox.get("backend") or global_sandbox.get("backend") or "docker").strip()
scope = agent_sandbox.get("scope")
if scope is None:
    scope = global_sandbox.get("scope")
if scope is None:
    per_session = agent_sandbox.get("perSession")
    if per_session is None:
        per_session = global_sandbox.get("perSession")
    scope = "session" if per_session is True else "shared" if per_session is False else "agent"

global_ssh = global_sandbox.get("ssh") if isinstance(global_sandbox.get("ssh"), dict) else {}
agent_ssh = {}
if scope != "shared" and isinstance(agent_sandbox.get("ssh"), dict):
    agent_ssh = agent_sandbox["ssh"]

def nullish(agent_value, global_value):
    return global_value if agent_value is None else agent_value

identity_file = nullish(agent_ssh.get("identityFile"), global_ssh.get("identityFile"))
identity_data = nullish(agent_ssh.get("identityData"), global_ssh.get("identityData"))
identity_file = identity_file.strip() if isinstance(identity_file, str) else ""
has_identity_data = bool(identity_data.strip()) if isinstance(identity_data, str) else isinstance(identity_data, dict)

if backend != "ssh" or has_identity_data:
    emit("skip")
if not identity_file:
    identity_file = str(Path(fallback_key_dir) / agent_id)
else:
    identity_file = expand_gateway_home(identity_file, "identityFile")
if not Path(identity_file).is_absolute():
    emit("config", "identityFile is relative and cannot be checked reliably")
emit("required", identity_file)
PY
}

json_field() {
  python3 - "$1" "$2" <<'PY'
import json
import sys

value = json.loads(sys.argv[1]).get(sys.argv[2], "")
sys.stdout.buffer.write((value if isinstance(value, str) else str(value)).encode())
PY
}

repair_entry() {
  python3 - "$1" "$2" "$3" <<'PY'
import json
import sys

resource, field, value = sys.argv[1:4]
print(json.dumps({"resource": resource, field: value}, separators=(",", ":")))
PY
}

cmd_check() {
  local gateway_user="$GATEWAY_USER_DEFAULT"
  local agent_filter=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --gateway-user) gateway_user="$2"; shift 2 ;;
      -h|--help) usage; exit 0 ;;
      --*) die "unknown flag: $1" ;;
      *) agent_filter="$1"; shift ;;
    esac
  done

  # Every per-agent probe below runs through `sudo`, which exits non-zero when
  # it is DENIED just as it does when the artefact is genuinely absent. Without
  # privilege the check therefore invents "home dir missing" / "workspace
  # missing" / "sshd -t failed" for a perfectly healthy tenant, and `repair`
  # acts on that fiction. Refuse to guess: report nothing rather than garbage.
  require_privilege

  local issues=()

  # Global prerequisites
  command -v setfacl >/dev/null 2>&1 \
    || issues+=("$(_issue error global setfacl "acl not installed" false)")
  sudo sshd -t 2>/dev/null \
    || issues+=("$(_issue error global sshd "sshd -t failed" false)")

  # Resolve key dir for agent-identity-file checks (must be runtime user's
  # home, not root's under sudo). Keep the resolved config: the per-agent
  # loop below consults it for each agent's sandbox backend.
  local _rc; _rc=$(detect_player_one_config 2>/dev/null || true)
  local check_key_dir; check_key_dir=$(resolve_key_dir "$_rc")

  # Gateway-user home must be mode 700 (protects IP from agents)
  local gw_home; gw_home=$(getent passwd "$gateway_user" 2>/dev/null | cut -d: -f6 || true)
  if [ -n "$gw_home" ] && [ -d "$gw_home" ]; then
    local mode; mode=$(stat -c %a "$gw_home" 2>/dev/null || echo "?")
    if [ "$mode" != "700" ]; then
      issues+=("$(_issue error gateway "$gateway_user" "gateway home '$gw_home' is mode $mode (want 700; agents could read plugin source/config)" true)")
    fi
  fi

  # Per-agent
  while IFS=: read -r name _ uid _ _ home _; do
    if [ "$uid" -ge "$SANDBOX_UID_MIN" ] && [ "$uid" -le "$SANDBOX_UID_MAX" ] \
       && [[ "$name" == oc-* ]] && [[ "$name" != oc-ws* ]]; then
      local agent_id="${name#oc-}"
      # Optional positional filter: `check <agent-id>` scopes to one agent.
      if [ -n "$agent_filter" ] && [ "$agent_id" != "$agent_filter" ]; then continue; fi
      local sshd_cfg; sshd_cfg=$(sshd_dropin_for "$agent_id")

      # Only inspect agents we actually manage
      [ -f "$sshd_cfg" ] || [ -f "$AUTH_KEYS_DIR/$name" ] || continue

      [ -f "$sshd_cfg" ]            || issues+=("$(_issue error agent "$agent_id" "sshd drop-in missing"       true)")
      [ -f "$AUTH_KEYS_DIR/$name" ] || issues+=("$(_issue error agent "$agent_id" "authorized_keys missing"    true)")
      sudo test -d "$home"          || issues+=("$(_issue error agent "$agent_id" "home dir missing"           true)")
      local home_stat; home_stat=$(sudo stat -c '%U:%G:%a' -- "$home" 2>/dev/null || true)
      if [ -n "$home_stat" ] && [ "$home_stat" != "root:$name:$SANDBOX_HOME_MODE" ]; then
        issues+=("$(_issue error agent "$agent_id" "home is $home_stat; its user could plant files later sessions read (want root:$name:$SANDBOX_HOME_MODE)" true)")
      fi
      local login_shell; login_shell=$(getent passwd "$name" | cut -d: -f7)
      [ "$login_shell" = "$SANDBOX_LOGIN_SHELL" ] \
        || issues+=("$(_issue error agent "$agent_id" "login shell '$login_shell' reads rc files (want $SANDBOX_LOGIN_SHELL)" true)")
      sudo test -d "$home/workspace" || issues+=("$(_issue warn agent "$agent_id" "workspace missing"          true)")
      # The per-agent identity key is an ssh-backend artifact only. Resolve the
      # composed per-agent/default config and honour a custom identityFile or
      # inline identityData instead of assuming <key-dir>/<agent-id>.
      local _identity_json _identity_status _identity_value
      _identity_json=$(agent_sandbox_identity_status "$_rc" "$agent_id" "$check_key_dir" "$gw_home")
      _identity_status=$(json_field "$_identity_json" status)
      _identity_value=$(json_field "$_identity_json" value)
      if [ "$_identity_status" = "required" ] && ! sudo -u "$gateway_user" test -f "$_identity_value"; then
        issues+=("$(_issue warn agent "$agent_id" "gateway identity file missing ($_identity_value)" false)")
      elif [ "$_identity_status" = "required" ] && ! sudo -u "$gateway_user" test -r "$_identity_value"; then
        issues+=("$(_issue warn agent "$agent_id" "gateway identity file unreadable by $gateway_user ($_identity_value)" false)")
      elif [ "$_identity_status" = "config" ]; then
        issues+=("$(_issue warn config "$agent_id" "$_identity_value" false)")
      fi
    fi
  done < <(getent passwd)

  # Per-share
  while IFS=: read -r grp _ gid _; do
    if [[ "$grp" == oc-wsrw-* ]] && [ "$gid" -ge "$SANDBOX_GID_MIN" ] && [ "$gid" -le "$SANDBOX_GID_MAX" ]; then
      local name="${grp#oc-wsrw-}"
      local share_dir; share_dir=$(share_dir_for "$name")
      local ro_grp; ro_grp=$(ro_group_for "$name")
      [ -d "$share_dir" ] || issues+=("$(_issue error share "$name" "share dir missing" true)")
      getent group "$ro_grp" >/dev/null 2>&1 || issues+=("$(_issue error share "$name" "ro group missing" true)")
      if [ -d "$share_dir" ]; then
        local mode; mode=$(stat -c %a "$share_dir")
        [ "$mode" = "2770" ] || issues+=("$(_issue warn share "$name" "dir mode $mode (want 2770)" true)")
      fi
    fi
  done < <(getent group)

  # Orphans
  if [ -d "$AUTH_KEYS_DIR" ]; then
    for k in "$AUTH_KEYS_DIR"/oc-*; do
      [ -e "$k" ] || continue
      local n; n=$(basename "$k")
      getent passwd "$n" >/dev/null 2>&1 || issues+=("$(_issue warn orphan authkey:"$n" "authorized_keys without matching user" true)")
    done
  fi
  for f in "$SSHD_DROPIN_DIR"/51-sandbox-oc-*.conf; do
    [ -e "$f" ] || continue
    local n; n=$(basename "$f" .conf | sed 's/^51-sandbox-//')
    getent passwd "$n" >/dev/null 2>&1 || issues+=("$(_issue warn orphan sshd-dropin:"$n" "sshd drop-in without matching user" true)")
  done

  local n=${#issues[@]}
  local body; body=$(printf "%s," "${issues[@]}"); body="${body%,}"
  printf '{"issues":[%s],"count":%d,"status":"%s"}\n' "$body" "$n" \
    "$([ "$n" -eq 0 ] && echo ok || echo issues)"
}

cmd_repair() {
  local prune=0
  local agent_filter=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --prune) prune=1; shift ;;
      -h|--help) usage; exit 0 ;;
      --*) die "unknown flag: $1" ;;
      *) agent_filter="$1"; shift ;;
    esac
  done
  [ -n "$agent_filter" ] && validate_id "$agent_filter"

  require_privilege

  local check_out
  if [ -n "$agent_filter" ]; then
    check_out=$(cmd_check "$agent_filter")
  else
    check_out=$(cmd_check)
  fi

  local fixed=() skipped=()
  while IFS= read -r encoded_issue; do
    [ -z "$encoded_issue" ] && continue
    local issue_json
    issue_json=$(python3 - "$encoded_issue" <<'PY'
import base64
import sys

sys.stdout.buffer.write(base64.b64decode(sys.argv[1]))
PY
)
    local severity itype resource fixable problem
    severity=$(json_field "$issue_json" severity)
    itype=$(json_field "$issue_json" type)
    resource=$(json_field "$issue_json" resource)
    fixable=$(json_field "$issue_json" fixable)
    problem=$(json_field "$issue_json" problem)

    # A scoped repair touches ONLY the named agent. `check <agent-id>` still
    # reports tenant-wide gateway/global/share/orphan findings, and acting on
    # them would make `repair <agent-id>` change things the caller never named
    # -- most sharply, chmod 700 on the runtime home. Skip, and say so.
    if [ -n "$agent_filter" ] \
       && { [ "$itype" != "agent" ] || [ "$resource" != "$agent_filter" ]; }; then
      skipped+=("$(repair_entry "$itype:$resource" reason "out of scope for agent '$agent_filter'")")
      continue
    fi
    if [ "$fixable" != "True" ] && [ "$fixable" != "true" ]; then
      skipped+=("$(repair_entry "$resource" reason "not fixable: $problem")")
      continue
    fi
    case "$itype" in
      agent)
        if cmd_agent_create "$resource" >/dev/null 2>&1; then
          fixed+=("$(repair_entry "agent:$resource" action recreate)")
        else
          skipped+=("$(repair_entry "agent:$resource" reason "recreate failed")")
        fi
        ;;
      share)
        if cmd_share_create "$resource" >/dev/null 2>&1; then
          fixed+=("$(repair_entry "share:$resource" action recreate)")
        else
          skipped+=("$(repair_entry "share:$resource" reason "recreate failed")")
        fi
        ;;
      gateway)
        local gw_home; gw_home=$(getent passwd "$resource" 2>/dev/null | cut -d: -f6 || true)
        if [ -n "$gw_home" ] && [ -d "$gw_home" ]; then
          sudo chmod 700 "$gw_home"
          fixed+=("$(repair_entry "gateway:$resource" action "chmod 700 $gw_home")")
        else
          skipped+=("$(repair_entry "gateway:$resource" reason "gateway home not found")")
        fi
        ;;
      orphan)
        if [ "$prune" -ne 1 ]; then
          skipped+=("$(repair_entry "$resource" reason "orphan (pass --prune to remove)")")
          continue
        fi
        local kind; kind="${resource%%:*}"
        local name; name="${resource#*:}"
        case "$kind" in
          authkey)       sudo rm -f "$AUTH_KEYS_DIR/$name" ;;
          sshd-dropin)   sudo rm -f "$SSHD_DROPIN_DIR/51-sandbox-$name.conf"
                         sudo sshd -t && reload_sshd ;;
        esac
        fixed+=("$(repair_entry "$resource" action pruned)")
        ;;
      global) skipped+=("$(repair_entry "global:$resource" reason "global issue requires operator: $problem")") ;;
    esac
  done < <(printf '%s' "$check_out" | python3 -c '
import base64, json, sys
data = json.load(sys.stdin)
for issue in data["issues"]:
    payload = json.dumps(issue, separators=(",", ":")).encode()
    print(base64.b64encode(payload).decode())
')

  local fixed_body; fixed_body=$(printf "%s," "${fixed[@]}"); fixed_body="${fixed_body%,}"
  local skip_body;  skip_body=$(printf  "%s," "${skipped[@]}"); skip_body="${skip_body%,}"
  printf '{"fixed":[%s],"skipped":[%s],"fixedCount":%d,"skippedCount":%d}\n' \
    "$fixed_body" "$skip_body" "${#fixed[@]}" "${#skipped[@]}"
}

# ── dispatch ─────────────────────────────────────────────────────────

usage() {
  cat <<EOF
Usage:
  $(basename "$0") agent create <id>
  $(basename "$0") agent delete <id>
  $(basename "$0") agent list
  $(basename "$0") agent info <id>

  $(basename "$0") share create <name>
  $(basename "$0") share delete <name>
  $(basename "$0") share list
  $(basename "$0") share info <name>
  $(basename "$0") share grant <name> <agent-id> --mode rw|ro
  $(basename "$0") share revoke <name> <agent-id>

  $(basename "$0") pkg update
  $(basename "$0") pkg install <package>...
  $(basename "$0") pkg remove <package>...

  $(basename "$0") admin enable <agent-id>
  $(basename "$0") admin disable <agent-id>

  $(basename "$0") check  [<agent-id>] [--gateway-user <name>]
  $(basename "$0") repair [<agent-id>] [--prune]

Both need root or passwordless sudo. A scoped repair fixes only that agent;
tenant-wide findings (gateway, global, share, orphan) are reported as skipped.
EOF
}

main() {
  local group="${1:-}"; shift || true
  case "$group" in
    agent)
      local sub="${1:-}"; shift || true
      case "$sub" in
        create) [ $# -ge 1 ] || { usage; exit 2; }; cmd_agent_create "$@" ;;
        delete) [ $# -ge 1 ] || { usage; exit 2; }; cmd_agent_delete "$@" ;;
        list)   cmd_agent_list ;;
        info)   [ $# -eq 1 ] || { usage; exit 2; }; cmd_agent_info "$1" ;;
        *) usage; exit 2 ;;
      esac ;;
    share)
      # DEPRECATED (2026-04-16): the pkg-style named-share + ACL-group system
      # has been superseded by the runtime's named-workspace model. New sharing
      # flows should use the `sandbox_workspace_share` plugin tool (a pure
      # access grant; the agent reads via sandbox_search_get_file). This
      # subcommand is retained for backwards compatibility on existing
      # installs and prints a warning.
      echo "warn: 'sandbox-agent share *' is deprecated; use the sandbox_workspace_share plugin tool" >&2
      local sub="${1:-}"; shift || true
      case "$sub" in
        create) [ $# -eq 1 ] || { usage; exit 2; }; cmd_share_create "$1" ;;
        delete) [ $# -eq 1 ] || { usage; exit 2; }; cmd_share_delete "$1" ;;
        list)   cmd_share_list ;;
        info)   [ $# -eq 1 ] || { usage; exit 2; }; cmd_share_info "$1" ;;
        grant)
          [ $# -eq 4 ] && [ "$3" = "--mode" ] || { usage; exit 2; }
          cmd_share_grant "$1" "$2" "$4" ;;
        revoke) [ $# -eq 2 ] || { usage; exit 2; }; cmd_share_revoke "$1" "$2" ;;
        *) usage; exit 2 ;;
      esac ;;
    pkg)
      local sub="${1:-}"; shift || true
      case "$sub" in
        update)  cmd_pkg_update ;;
        install) cmd_pkg_install "$@" ;;
        remove)  cmd_pkg_remove "$@" ;;
        *) usage; exit 2 ;;
      esac ;;
    admin)
      local sub="${1:-}"; shift || true
      case "$sub" in
        enable)  [ $# -eq 1 ] || { usage; exit 2; }; cmd_admin_enable "$1" ;;
        disable) [ $# -eq 1 ] || { usage; exit 2; }; cmd_admin_disable "$1" ;;
        *) usage; exit 2 ;;
      esac ;;
    bind)
      # RETIRED (2026-07-03): workspace shares are pure DB access grants now,
      # served host-side by the sandbox_search_get_file plugin tool. Bind
      # mounts needed CAP_SYS_ADMIN (absent in k8s pods -- they failed on
      # every tenant) and the jail's fs-bridge never exposed them anyway.
      die "'sandbox-agent bind' is retired -- shares are access grants served by the plugin's sandbox KB tools (sandbox_search_get_file); nothing is mounted" ;;
    check)  cmd_check "$@" ;;
    repair) cmd_repair "$@" ;;
    -h|--help|help|"") usage; [ -z "$group" ] && exit 2 || exit 0 ;;
    *) usage; exit 2 ;;
  esac
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
