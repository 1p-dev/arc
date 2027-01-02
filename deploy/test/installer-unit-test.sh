#!/usr/bin/env bash
# Fast unit tests for deploy/install.sh, deploy/upgrade.sh, deploy/restore.sh, and deploy/smoke-check.sh.
# Runs anywhere with bash, tar, openssl, and sha256sum/shasum (no Docker daemon required).

set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(CDPATH='' cd -- "${SCRIPT_DIR}/.." && pwd)"

PASS=0
FAIL=0
WORK_ROOT="$(mktemp -d)"

cleanup() {
  rm -rf "$WORK_ROOT"
}
trap cleanup EXIT INT TERM

# BEGIN_HOST_ISOLATION
# Isolate the entire suite from host Docker, sudo, package managers, and Docker env
# vars so no test can ever reach a real Docker binary or daemon on any host or VM.
unset DOCKER_HOST DOCKER_CONTEXT DOCKER_TLS_VERIFY DOCKER_CERT_PATH DOCKER_CONFIG \
      COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES COMPOSE_ENV_FILES \
      BASH_ENV ENV

SAFE_SYS_BIN="${WORK_ROOT}/safe-sys-bin"
mkdir -p "$SAFE_SYS_BIN"

# Explicit allowlist of standard non-Docker, non-privilege utilities needed by the
# deploy scripts and unit tests (deliberately omits docker, docker-compose, sudo,
# colima, brew, podman, systemctl, service, usermod, dpkg-query, apt-get, etc.).
# Uses `type -P` so shell builtins (like printf/echo/test) resolve to real binaries
# rather than dangling relative symlinks.
SAFE_SYS_TOOLS=(
  awk gawk mawk nawk bash sh dash
  basename dirname cat chmod chown cmp comm cp cut date dd df diff du
  echo env expr false find free grep egrep fgrep gzip gunzip head hostname
  id install jq kill ln ls locale mkdir mktemp mv node nproc od openssl
  paste perl pgrep pkill printf ps pwd python3 readlink realpath rm rmdir
  script sed seq setsid sha256sum shasum sleep sort stat stty sw_vers sysctl
  tail tar tee test timeout touch tr true uname uniq vm_stat wc whoami xargs
  curl base64 getconf hexdump tput xxd
)
for _safe_tool in "${SAFE_SYS_TOOLS[@]}"; do
  _safe_tool_path="$(type -P "$_safe_tool" 2>/dev/null || true)"
  if [[ -n "$_safe_tool_path" && "$_safe_tool_path" == /* ]]; then
    ln -sf "$_safe_tool_path" "${SAFE_SYS_BIN}/${_safe_tool}"
  fi
done
unset _safe_tool _safe_tool_path

for _forbid in docker docker-compose sudo colima brew podman systemctl service usermod; do
  if [[ -e "${SAFE_SYS_BIN}/${_forbid}" ]]; then
    printf 'FATAL: forbidden host binary %s present in SAFE_SYS_BIN\n' "$_forbid" >&2
    exit 1
  fi
done
unset _forbid

export SAFE_SYS_BIN
export PATH="${SAFE_SYS_BIN}"
hash -r 2>/dev/null || true
# END_HOST_ISOLATION

# Fold needs an embedding provider on every install. Tests about other things give
# it this fake Gemini key file.
DEFAULT_GEMINI_KEY_FILE="${WORK_ROOT}/default-gemini.key"
printf 'AIzaDefaultTestKey-%s\n' "$$" > "$DEFAULT_GEMINI_KEY_FILE" # secret-scan-ok: fake test value
PROV=(--fold-gemini-key-file "$DEFAULT_GEMINI_KEY_FILE")

pass() {
  PASS=$((PASS + 1))
  printf '[PASS] %s\n' "$1"
}

fail() {
  FAIL=$((FAIL + 1))
  printf '[FAIL] %s\n' "$1" >&2
}

assert_contains() {
  local haystack="$1"
  local needle="$2"
  local label="$3"
  if grep -Fq -- "$needle" <<< "$haystack"; then
    pass "$label"
  else
    fail "$label (expected substring: $needle)"
    printf '  --- output ---\n%s\n  --------------\n' "$haystack" >&2
  fi
}

assert_not_contains() {
  local haystack="$1"
  local needle="$2"
  local label="$3"
  if ! grep -Fq -- "$needle" <<< "$haystack"; then
    pass "$label"
  else
    fail "$label (unexpected substring: $needle)"
  fi
}

assert_eq() {
  local got="$1"
  local want="$2"
  local label="$3"
  if [[ "$got" == "$want" ]]; then
    pass "$label"
  else
    fail "$label (got: $got, want: $want)"
  fi
}

# Build a release tarball matching GitHub's archive layout (arc-<ver>/deploy/...).
make_release_tarball() {
  local ver="$1"
  local out_tgz="$2"
  local fold_ver="${3:-0.6.4}"
  local traefik_img="${4:-traefik:v3.6.25}"
  local qdrant_img="${5:-qdrant/qdrant:v1.13.6}"
  local stage="${WORK_ROOT}/pkg-${ver}-$$"
  mkdir -p "${stage}/arc-${ver}/deploy"
  cp "${DEPLOY_DIR}/docker-compose.yml" "${stage}/arc-${ver}/deploy/"
  cp "${DEPLOY_DIR}/install.sh" "${stage}/arc-${ver}/deploy/"
  cp "${DEPLOY_DIR}/upgrade.sh" "${stage}/arc-${ver}/deploy/"
  cp "${DEPLOY_DIR}/restore.sh" "${stage}/arc-${ver}/deploy/"
  cp "${DEPLOY_DIR}/smoke-check.sh" "${stage}/arc-${ver}/deploy/"
  cat > "${stage}/arc-${ver}/deploy/versions.env" <<EOF
ARC_VERSION=${ver}
FOLD_VERSION=${fold_ver}
QDRANT_IMAGE=${qdrant_img}
TRAEFIK_IMAGE=${traefik_img}
BACKUP_HELPER_IMAGE=alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab
EOF
  tar -czf "$out_tgz" -C "$stage" "arc-${ver}"
  rm -rf "$stage"
}

# Create a stubbed docker binary that logs calls and simulates volumes/containers.
make_docker_stub() {
  local bin_dir="$1"
  local state_dir="$2"
  mkdir -p "$bin_dir" "$state_dir/volumes"
  cat > "${bin_dir}/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
STATE="${STUB_DOCKER_STATE:?}"
printf '%s\n' "$*" >> "${STATE}/docker.log"

case "${1:-}" in
  info)
    if [[ "${2:-}" == "--format" ]]; then
      if [[ "${3:-}" == *"Name"* ]]; then
        echo "${STUB_DOCKER_NAME:-docker-host}"
      else
        echo "${STUB_DOCKER_OS:-Ubuntu 24.04 LTS}"
      fi
    fi
    exit "${STUB_DOCKER_INFO_RC:-0}"
    ;;
  context)
    if [[ "${2:-}" == "show" && -n "${STUB_DOCKER_CONTEXT:-}" ]]; then
      echo "${STUB_DOCKER_CONTEXT}"
    elif [[ "${2:-}" == "inspect" && -n "${STUB_DOCKER_CONTEXT_HOST:-}" ]]; then
      echo "${STUB_DOCKER_CONTEXT_HOST}"
    fi
    exit 0
    ;;
  version)
    echo "${STUB_ENGINE_VERSION:-28.5.1}"
    exit 0
    ;;
  image)
    exit 0
    ;;
  pull)
    exit "${STUB_DOCKER_PULL_RC:-0}"
    ;;
  rm)
    if [[ -f "${STATE}/created-ids" ]]; then
      for arg in "$@"; do
        [[ "$arg" == "rm" || "$arg" == -* ]] && continue
        grep -vxF "$arg" "${STATE}/created-ids" > "${STATE}/created-ids.tmp" 2>/dev/null || true
        mv -f "${STATE}/created-ids.tmp" "${STATE}/created-ids"
      done
    fi
    exit 0
    ;;
  volume)
    sub="${2:-}"
    vname="${3:-}"
    if [[ "$sub" == "inspect" ]]; then
      [[ -d "${STATE}/volumes/${vname}" ]] && exit 0 || exit 1
    elif [[ "$sub" == "create" ]]; then
      mkdir -p "${STATE}/volumes/${vname}"
      printf '%s\n' "$vname"
      exit 0
    elif [[ "$sub" == "ls" ]]; then
      if [[ "${STUB_DOCKER_VOLUME_LS_RC:-0}" != "0" ]]; then
        exit "${STUB_DOCKER_VOLUME_LS_RC}"
      fi
      if [[ "$*" == *"label=com.docker.compose.project="* ]]; then
        if [[ -n "${STUB_DOCKER_VOLUME_LS_LINES:-}" ]]; then
          printf '%s\n' "${STUB_DOCKER_VOLUME_LS_LINES}"
        fi
      else
        if [[ -n "${STUB_DOCKER_VOLUME_LS_LINES:-}" ]]; then
          printf '%s\n' "${STUB_DOCKER_VOLUME_LS_LINES}"
        fi
        if [[ -n "${STUB_DOCKER_VOLUME_LS_UNLABELLED:-}" ]]; then
          printf '%s\n' "${STUB_DOCKER_VOLUME_LS_UNLABELLED}"
        fi
      fi
      exit 0
    fi
    exit 0
    ;;
  ps)
    if [[ "${STUB_DOCKER_PS_RC:-0}" != "0" ]]; then
      exit "${STUB_DOCKER_PS_RC}"
    fi
    if [[ -n "${STUB_DOCKER_PS_FILE:-}" && -f "${STUB_DOCKER_PS_FILE}" ]]; then
      cat "${STUB_DOCKER_PS_FILE}"
    elif [[ -n "${STUB_DOCKER_PS_LINES:-}" ]]; then
      printf '%s\n' "${STUB_DOCKER_PS_LINES}"
    fi
    exit 0
    ;;
  inspect)
    # Return Status, ExitCode, Name, or Compose config_files label for container ids
    fmt="${3:-}"
    cid="${4:-}"
    if [[ "$fmt" == *"State.Status"* ]]; then
      echo "${STUB_INSPECT_STATUS:-exited}"
    elif [[ "$fmt" == *"State.ExitCode"* ]]; then
      if [[ -n "${STUB_EXIT_137_CID:-}" && "$cid" == "$STUB_EXIT_137_CID" ]]; then
        echo "137"
      else
        echo "0"
      fi
    elif [[ "$fmt" == *"config_files"* ]]; then
      if [[ -n "${STUB_INSPECT_CONFIG_FILES:-}" ]]; then
        printf '%s\n' "${STUB_INSPECT_CONFIG_FILES}"
      fi
    elif [[ "$fmt" == *"Name"* ]]; then
      echo "/${cid}"
    fi
    exit 0
    ;;
  run)
    # Simulate du -sk, tar czf backup, and tar xzf restore against STATE/volumes/<vol>
    src_vol=""
    dst_dir=""
    dst_vol=""
    src_dir=""
    state_vol=""
    shift
    while (( $# > 0 )); do
      case "$1" in
        --rm|-i) shift ;;
        -v)
          spec="$2"
          shift 2
          left="${spec%%:*}"
          rest="${spec#*:}"
          mount_pt="${rest%%:*}"
          if [[ "$mount_pt" == "/state" ]]; then
            state_vol="$left"
          elif [[ "$mount_pt" == "/src" && "$left" != /* ]]; then
            src_vol="$left"
          elif [[ "$mount_pt" == "/dst" && "$left" == /* ]]; then
            dst_dir="$left"
          elif [[ "$mount_pt" == "/dst" && "$left" != /* ]]; then
            dst_vol="$left"
          elif [[ "$mount_pt" == "/src" && "$left" == /* ]]; then
            if [[ "${STUB_FORBID_HOST_SRC_MOUNT:-0}" == "1" ]]; then
              echo "stub error: host bind mount to /src is forbidden ($spec)" >&2
              exit 1
            fi
            src_dir="$left"
          fi
          ;;
        *) break ;;
      esac
    done
    # Skip image arg
    shift || true
    cmd="${1:-}"
    if [[ -n "$state_vol" ]]; then
      # The state disk check: database KiB, then free KiB. After the first call, the _AFTER value if one is set.
      calls="$(( $(cat "${STATE}/state-disk-calls" 2>/dev/null || echo 0) + 1 ))"
      echo "$calls" > "${STATE}/state-disk-calls"
      free="${STUB_STATE_FREE_KB:-99999999}"
      (( calls > 1 )) && free="${STUB_STATE_FREE_KB_AFTER:-$free}"
      printf '%s\n%s\n' "${STUB_STATE_DB_KB:-1024}" "$free"
      exit 0
    elif [[ "$cmd" == "du" ]]; then
      echo "${STUB_DU_KB:-64} /src"
      exit 0
    elif [[ "$cmd" == "tar" && "${2:-}" == "czf" ]]; then
      sleep "${STUB_RUN_SLEEP:-0}"
      archive_path="$3"
      if [[ "$archive_path" == "-" ]]; then
        tar -czf - -C "${STATE}/volumes/${src_vol}" .
      else
        archive_name="$(basename "$archive_path")"
        tar -czf "${dst_dir}/${archive_name}" -C "${STATE}/volumes/${src_vol}" .
      fi
      exit 0
    elif [[ "$cmd" == "tar" && "${2:-}" == "tzf" ]]; then
      if [[ "${3:-}" == "-" ]]; then
        tar -tzf - >/dev/null
      else
        archive_name="$(basename "$3")"
        tar -tzf "${src_dir}/${archive_name}" >/dev/null
      fi
      exit $?
    elif [[ "$cmd" == "sh" && "${2:-}" == "-c" ]]; then
      archive_name="${5:-${dst_vol#*_}.tar.gz}"
      if [[ -n "${STUB_FAIL_EXTRACT_ARCHIVE:-}" && ( "$archive_name" == "$STUB_FAIL_EXTRACT_ARCHIVE" || "$dst_vol" == *"_${STUB_FAIL_EXTRACT_ARCHIVE%.tar.gz}" ) ]]; then
        echo "tar: short read" >&2
        exit 2
      fi
      rm -rf "${STATE}/volumes/${dst_vol:?}"/*
      if [[ -n "$src_dir" ]]; then
        tar -xzf "${src_dir}/${archive_name}" -C "${STATE}/volumes/${dst_vol}"
      else
        tar -xzf - -C "${STATE}/volumes/${dst_vol}"
      fi
      exit 0
    fi
    exit 0
    ;;
  compose)
    # Find compose subcommand (skipping -f / --env-file / --profile flags)
    shift
    env_file_arg=""
    while (( $# > 0 )); do
      case "$1" in
        --env-file) env_file_arg="$2"; shift 2 ;;
        -f|--profile) shift 2 ;;
        *) break ;;
      esac
    done
    sub="${1:-}"
    case "$sub" in
      version)
        [[ "${STUB_COMPOSE_MISSING:-0}" == "1" ]] && exit 1
        echo "Docker Compose version ${STUB_COMPOSE_VERSION:-v2.30.0}"
        exit 0
        ;;
      pull)
        if [[ -n "$env_file_arg" && -f "$env_file_arg" ]]; then
          cp "$env_file_arg" "${STATE}/last-pull.env"
        fi
        sleep "${STUB_COMPOSE_PULL_SLEEP:-0}"
        exit "${STUB_COMPOSE_PULL_RC:-0}"
        ;;
      ps)
        if [[ "$*" == *"--status created"* ]]; then
          if [[ "${STUB_COMPOSE_PS_CATCH_SIGINT:-0}" == "1" ]]; then
            python3 -I -c '
import signal, sys, time
def on_sig(sig, frame):
    print("ps-cancelled-by-sigint", file=sys.stderr, flush=True)
    sys.exit(1)
signal.signal(signal.SIGINT, on_sig)
signal.signal(signal.SIGTERM, on_sig)
time.sleep(float(sys.argv[1]))
' "${STUB_COMPOSE_PS_SLEEP:-1.5}" || exit $?
          fi
          [[ -s "${STATE}/created-ids" ]] && cat "${STATE}/created-ids"
          exit 0
        fi
        if [[ "$*" == *"--format"* ]]; then
          if [[ -n "${STUB_PS_STATUS_FILE:-}" && -f "${STUB_PS_STATUS_FILE}" ]]; then
            cat "${STUB_PS_STATUS_FILE}"
          elif [[ -s "${STATE}/created-ids" ]]; then
            printf 'gateway created \nui created \ntraefik running \nsearch-indexer running \nfold running healthy\nqdrant running \n'
          else
            printf 'traefik running \nui running \ngateway running healthy\nsearch-indexer running \nfold running healthy\nqdrant running \n'
          fi
          exit 0
        fi
        if [[ "$*" == *"--services"* && -n "${STUB_PS_SERVICES+x}" ]]; then
          if [[ -n "${STUB_PS_SERVICES}" ]]; then
            printf '%s\n' ${STUB_PS_SERVICES}
          fi
        elif [[ -n "${STUB_PS_IDS:-}" ]]; then
          printf '%s\n' $STUB_PS_IDS
        fi
        exit 0
        ;;
      stop)
        exit 0
        ;;
      up)
        if [[ "${STUB_FAIL_IF_CREATED:-0}" == "1" && -s "${STATE}/created-ids" ]]; then
          echo "dependency failed to start: container $(head -n 1 "${STATE}/created-ids") has no healthcheck configured" >&2
          exit 1
        fi
        if [[ "${STUB_COMPOSE_UP_CATCH_SIGINT:-0}" == "1" ]]; then
          python3 -I -c '
import signal, sys, time
def on_sig(sig, frame):
    print("compose-cancelled-by-sigint", flush=True)
    sys.exit(1)
signal.signal(signal.SIGINT, on_sig)
signal.signal(signal.SIGTERM, on_sig)
time.sleep(float(sys.argv[1]))
' "${STUB_COMPOSE_UP_SLEEP:-2}" || exit $?
        else
          sleep "${STUB_COMPOSE_UP_SLEEP:-0}"
        fi
        printf 'up-done\n' >> "${STATE}/docker.log"
        exit 0
        ;;
      *)
        exit 0
        ;;
    esac
    ;;
esac
exit 0
STUB
  chmod +x "${bin_dir}/docker"
}

# ============================================================================
# 1. install.sh argument, version, OS, preflight, and macOS dry-run checks
# ============================================================================

echo "=== 1. install.sh checks ==="

set +e
out="$("${DEPLOY_DIR}/install.sh" --version latest --dry-run 2>&1)"
rc=$?
set -e
assert_eq "$rc" "2" "install.sh refuses --version latest"
assert_contains "$out" '"latest" is not allowed' "install.sh latest refusal text"

set +e
out="$("${DEPLOY_DIR}/install.sh" --version not-a-ver --dry-run 2>&1)"
rc=$?
set -e
assert_eq "$rc" "2" "install.sh refuses invalid version"

set +e
out="$("${DEPLOY_DIR}/install.sh" --dry-run --os windows --version v4.1.0 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "install.sh refuses native Windows"
assert_contains "$out" "wsl --install" "native Windows refusal points to WSL2"
assert_contains "$out" "In the Ubuntu window, run the installer command again." "native Windows refusal says where to run the installer"
assert_contains "$out" "error 0x80370102" "native Windows refusal covers virtualisation turned off"
assert_contains "$out" "deploy/README.md#windows-wsl2" "native Windows refusal links the README's Windows steps"
assert_contains "$out" "not tested yet" "native Windows refusal notes WSL2 is not tested yet"

set +e
out="$("${DEPLOY_DIR}/install.sh" --os macos --version v4.1.0 2>&1)"
rc=$?
set -e
assert_eq "$rc" "2" "install.sh refuses --os without --dry-run"

set +e
out="$(ARC_INSTALL_MEM_MIB_OVERRIDE=4096 ARC_INSTALL_DISK_GIB_OVERRIDE=50 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os linux --version v4.1.0 --non-interactive --dir "${WORK_ROOT}/low-ram" "${PROV[@]}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "install.sh preflight refuses < 8 GB RAM"
assert_contains "$out" "Memory check failed" "RAM failure message"

set +e
out="$(ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=5 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os linux --version v4.1.0 --non-interactive --dir "${WORK_ROOT}/low-disk" "${PROV[@]}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "install.sh preflight refuses < 15 GB disk"
assert_contains "$out" "Disk space check failed" "disk failure message"

set +e
out="$(ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=0 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os linux --version v4.1.0 --non-interactive --dir "${WORK_ROOT}/zero-disk" "${PROV[@]}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "install.sh preflight refuses 0 GB free disk (under 1 GiB)"
assert_contains "$out" "Disk space check failed: found 0 GB free" "0 GB disk failure message"

DF_ZERO_BIN="${WORK_ROOT}/df-zero-bin"
mkdir -p "$DF_ZERO_BIN"
cat > "${DF_ZERO_BIN}/df" <<'STUBDF'
#!/usr/bin/env bash
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 10485760 9973760 512000 96%% /\n'
STUBDF
chmod +x "${DF_ZERO_BIN}/df"
set +e
out="$(PATH="${DF_ZERO_BIN}:$PATH" ARC_INSTALL_MEM_MIB_OVERRIDE=16384 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os linux --version v4.1.0 --non-interactive --dir "${WORK_ROOT}/sub1g-disk" "${PROV[@]}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "install.sh preflight refuses df < 1 GiB (truncates to 0 GiB)"
assert_contains "$out" "Disk space check failed: found 0 GB free" "df < 1 GiB reports 0 GB free"

set +e
out="$(ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=-1 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os linux --version v4.1.0 --install-docker --non-interactive --dir "${WORK_ROOT}/unknown-disk" "${PROV[@]}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "install.sh preflight skips disk check on -1 sentinel"

DF_FAIL_BIN="${WORK_ROOT}/df-fail-bin"
mkdir -p "$DF_FAIL_BIN"
cat > "${DF_FAIL_BIN}/df" <<'STUBDF'
#!/usr/bin/env bash
exit 1
STUBDF
chmod +x "${DF_FAIL_BIN}/df"
set +e
out="$(PATH="${DF_FAIL_BIN}:$PATH" ARC_INSTALL_MEM_MIB_OVERRIDE=16384 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os linux --version v4.1.0 --install-docker --non-interactive --dir "${WORK_ROOT}/df-fail-disk" "${PROV[@]}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "install.sh preflight carries on when df cannot measure free space (-1 sentinel)"

# macOS arm64 dry-run (Homebrew missing, 8 GB Mac warning, telemetry opt-out)
out="$(ARC_INSTALL_ARCH_OVERRIDE=arm64 ARC_INSTALL_MEM_MIB_OVERRIDE=8192 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os macos --version v4.1.0 --install-docker --non-interactive --dir "${WORK_ROOT}/mac-dry" "${PROV[@]}" 2>&1)"
assert_contains "$out" "HOMEBREW_NO_ANALYTICS=1" "macOS dry-run disables Homebrew telemetry"
assert_contains "$out" "DO_NOT_TRACK=1" "macOS dry-run sets DO_NOT_TRACK=1"
assert_contains "$out" "brew install colima docker docker-compose" "macOS dry-run installs Colima + Docker CLIs"
assert_contains "$out" "cliPluginsExtraDirs" "macOS dry-run configures Compose plugin dir"
assert_contains "$out" "colima start --cpu 4 --memory 8 --arch aarch64" "macOS arm64 dry-run starts Colima aarch64 4 CPU 8 GB"
assert_contains "$out" "brew services start colima" "macOS dry-run starts Colima at login"
assert_contains "$out" "--colima-memory 6" "macOS 8 GB dry-run shows 8 GB note"
assert_contains "$out" "ARC_VERSION=4.1.0" "macOS dry-run pins ARC_VERSION without leading v"

# WSL2 dry-run
out="$(ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os wsl2 --version v4.1.0 --install-docker --non-interactive --dir "${WORK_ROOT}/wsl-dry" "${PROV[@]}" 2>&1)"
assert_contains "$out" "https://get.docker.com" "WSL2 dry-run uses Docker Linux script"
assert_contains "$out" "service docker start" "WSL2 dry-run handles service start"

# ============================================================================
# 2. install.sh live extraction, .env generation (with $ in password), idempotency, Docker-absent install
# ============================================================================

echo "=== 2. install.sh tarball + .env + idempotency + Docker-absent flow ==="

TGZ_410="${WORK_ROOT}/v4.1.0.tar.gz"
TGZ_420="${WORK_ROOT}/v4.2.0.tar.gz"
make_release_tarball "4.1.0" "$TGZ_410" "0.6.4"
make_release_tarball "4.2.0" "$TGZ_420" "0.6.5"

# Test Docker-absent -> consent -> sudo installs stub docker -> install succeeds
DABS_BIN="${WORK_ROOT}/dabs-bin"
DABS_STATE="${WORK_ROOT}/dabs-state"
mkdir -p "$DABS_BIN" "$DABS_STATE"
# Put a curl wrapper that handles get.docker.com locally and delegates file:// to real curl
cat > "${DABS_BIN}/curl" <<EOF
#!/usr/bin/env bash
for arg in "\$@"; do
  if [[ "\$arg" == "https://get.docker.com" ]]; then
    out_file=""
    prev=""
    for a in "\$@"; do
      if [[ "\$prev" == "-o" ]]; then out_file="\$a"; fi
      prev="\$a"
    done
    printf '#!/bin/sh\necho "installing docker"\n' > "\$out_file"
    exit 0
  fi
done
exec "${SAFE_SYS_BIN}/curl" "\$@"
EOF
chmod +x "${DABS_BIN}/curl"

# Stub sudo: when running get-docker.sh, install our stub docker into DABS_BIN!
cat > "${DABS_BIN}/sudo" <<EOF
#!/usr/bin/env bash
if [[ "\$1" == "sh" && "\$2" == *get-docker.sh ]]; then
  cp "${WORK_ROOT}/docker-stub-template" "${DABS_BIN}/docker"
  chmod +x "${DABS_BIN}/docker"
  exit 0
fi
if [[ "\$1" == "docker" ]]; then
  shift
  exec "${DABS_BIN}/docker" "\$@"
fi
exit 0
EOF
chmod +x "${DABS_BIN}/sudo"

# Build the template docker stub
make_docker_stub "${WORK_ROOT}/tmpl-bin" "$DABS_STATE"
cp "${WORK_ROOT}/tmpl-bin/docker" "${WORK_ROOT}/docker-stub-template"

INSTALL_DIR="${WORK_ROOT}/inst-1"
PW_FILE="${WORK_ROOT}/pw.txt"
# shellcheck disable=SC2016
printf "p'w\$x #1\n" > "$PW_FILE"

# Construct PATH without real docker so docker appears absent initially
CLEAN_PATH="${DABS_BIN}:${SAFE_SYS_BIN}"
if PATH="$CLEAN_PATH" command -v docker >/dev/null 2>&1; then
  fail "section 2 CLEAN_PATH starts with docker absent"
else
  pass "section 2 CLEAN_PATH starts with docker absent"
fi
out="$(PATH="$CLEAN_PATH" USER=alice STUB_DOCKER_STATE="$DABS_STATE" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --install-docker --skip-smoke \
    --dir "$INSTALL_DIR" \
    --tarball-url "file://${TGZ_410}" \
    --username "alice" \
    --password-file "$PW_FILE" \
    --url "https://arc.example.com/" \
    --with-fold --no-voice "${PROV[@]}" 2>&1)"

assert_contains "$out" "Arc v4.1.0 is running at: https://arc.example.com" "install.sh completes from Docker-absent state"
assert_eq "$([[ -x "${DABS_BIN}/docker" ]] && echo installed || echo missing)" "installed" "section 2 Docker-absent flow ran stub get-docker.sh installer"
assert_contains "$(cat "${DABS_STATE}/docker.log")" "compose pull" "section 2 ran stub docker compose pull (not real Docker)"
assert_contains "$(cat "${DABS_STATE}/docker.log")" "compose up -d" "section 2 ran stub docker compose up -d (not real Docker)"
assert_contains "$out" "Memory search (Fold) is part of Arc; it uses Google Gemini for embeddings." "install summary says Fold is part of Arc and names its provider"
assert_eq "$(stat -c '%a' "${INSTALL_DIR}/.env")" "600" ".env created with mode 600"

env_text="$(cat "${INSTALL_DIR}/.env")"
assert_contains "$env_text" "ARC_VERSION=4.1.0" ".env pins ARC_VERSION=4.1.0"
assert_not_contains "$env_text" "COMPOSE_PROFILES=" ".env needs no compose profile for Fold (it always starts)"
assert_contains "$env_text" "FOLD_URL=http://fold:3030" ".env points the gateway at Fold"
assert_contains "$env_text" "FOLD_TOKEN=fold_" ".env writes a Fold token"
assert_contains "$env_text" "GOOGLE_API_KEY=AIzaDefaultTestKey-" ".env writes the Gemini key from the key file" # secret-scan-ok: fake test value
assert_contains "$env_text" "FOLD_VERSION=0.6.4" ".env pins FOLD_VERSION from versions.env"
assert_not_contains "$env_text" "FOLD_IMAGE=" ".env leaves FOLD_IMAGE unset by default"
assert_contains "$env_text" "PLAYER_ONE_SEED_USERNAME=alice" ".env writes username"
assert_contains "$env_text" "PLAYER_ONE_PUBLIC_URL=https://arc.example.com" ".env strips trailing slash from URL"
# shellcheck disable=SC2016
assert_contains "$env_text" 'PLAYER_ONE_SEED_PASSWORD="p'\''w\$x #1"' ".env safely double-quotes password containing single quote, dollar sign, and spaces"

# Verify idempotency: re-running install.sh never overwrites .env
orig_env_hash="$(sha256sum "${INSTALL_DIR}/.env" | awk '{print $1}')"
out="$(PATH="$CLEAN_PATH" STUB_DOCKER_STATE="$DABS_STATE" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke \
    --dir "$INSTALL_DIR" \
    --version v4.2.0 \
    --password "DIFFERENT" 2>&1)"
new_env_hash="$(sha256sum "${INSTALL_DIR}/.env" | awk '{print $1}')"
assert_eq "$new_env_hash" "$orig_env_hash" "re-running install.sh never overwrites .env"
assert_contains "$out" "Your existing .env file will not be overwritten." "re-run prints idempotency message"
assert_contains "$out" "./upgrade.sh v4.2.0" "re-run points to upgrade.sh"

# ============================================================================
# 3. upgrade.sh guards (latest, equal, downgrade, custom Fold path, stop order, exit 137, fastembed-cache)
# ============================================================================

echo "=== 3. upgrade.sh guards and backup flow ==="

UPG_BIN="${WORK_ROOT}/upg-bin"
UPG_STATE="${WORK_ROOT}/upg-state"
make_docker_stub "$UPG_BIN" "$UPG_STATE"

# Seed simulated Docker volumes including fastembed-cache (which MUST be skipped!)
mkdir -p "${UPG_STATE}/volumes/arc_player-one-home/vault-keys"
printf '{"key":"v1"}\n' > "${UPG_STATE}/volumes/arc_player-one-home/vault-keys/keyring.json"
mkdir -p "${UPG_STATE}/volumes/arc_player-one-state"
printf 'sqlite-v1\n' > "${UPG_STATE}/volumes/arc_player-one-state/vault.db"
mkdir -p "${UPG_STATE}/volumes/arc_fold-data"
printf 'fold-v1\n' > "${UPG_STATE}/volumes/arc_fold-data/fold.db"
printf 'wal-v1\n' > "${UPG_STATE}/volumes/arc_fold-data/fold.db-wal"
mkdir -p "${UPG_STATE}/volumes/arc_qdrant-data"
printf 'vec-v1\n' > "${UPG_STATE}/volumes/arc_qdrant-data/collection.bin"
mkdir -p "${UPG_STATE}/volumes/arc_fold-secret"
printf 'fold_abcd1234_faketoken\n' > "${UPG_STATE}/volumes/arc_fold-secret/token" # secret-scan-ok: fake test value
mkdir -p "${UPG_STATE}/volumes/arc_fastembed-cache"
printf 'big-model-cache\n' > "${UPG_STATE}/volumes/arc_fastembed-cache/model.onnx"

# Refuses latest
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" "${INSTALL_DIR}/upgrade.sh" latest 2>&1)"
rc=$?
set -e
assert_eq "$rc" "2" "upgrade.sh refuses latest"
assert_contains "$out" '"latest" is not allowed' "upgrade.sh latest message"

# Equal version exits 0
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" "${INSTALL_DIR}/upgrade.sh" v4.1.0 2>&1)"
assert_contains "$out" "Arc is already running v4.1.0" "upgrade.sh same version no-op"

# Downgrade without --restore refused
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" "${INSTALL_DIR}/upgrade.sh" v4.0.0 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "upgrade.sh refuses downgrade without --restore"
assert_contains "$out" "Database changes only go forward" "downgrade refusal contains forward-only warning"

# Custom Fold path outside /data refused BEFORE stopping containers
cp "${INSTALL_DIR}/.env" "${WORK_ROOT}/env.saved"
printf 'ATTACHMENTS_PATH=/mnt/custom-attachments\n' >> "${INSTALL_DIR}/.env"
: > "${UPG_STATE}/docker.log"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${INSTALL_DIR}/upgrade.sh" v4.2.0 --backup --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "upgrade.sh refuses backup when Fold custom path is outside /data"
assert_contains "$out" "ATTACHMENTS_PATH" "custom Fold path refusal names variable"
assert_not_contains "$(cat "${UPG_STATE}/docker.log")" "stop" "custom Fold path refusal happens before stopping containers"
cp "${WORK_ROOT}/env.saved" "${INSTALL_DIR}/.env"
chmod 600 "${INSTALL_DIR}/.env"

# Exit code 137 (SIGKILL) aborts backup and restarts old stack
: > "${UPG_STATE}/docker.log"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_PS_IDS="arc-fold-1 arc-qdrant-1 arc-gateway-1" STUB_EXIT_137_CID="arc-fold-1" \
  "${INSTALL_DIR}/upgrade.sh" v4.2.0 --backup --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "upgrade.sh aborts backup when container exits with code 137"
assert_contains "$out" "exited with code 137" "exit 137 message printed"
assert_contains "$(cat "${UPG_STATE}/docker.log")" "compose up -d" "exit 137 restarts old stack"
assert_contains "$(cat "${INSTALL_DIR}/.env")" "ARC_VERSION=4.1.0" "exit 137 leaves ARC_VERSION untouched"

# The disk that holds the state volume is too full for a copy of the databases, though the install folder has room
: > "${UPG_STATE}/docker.log"
rm -f "${UPG_STATE}/state-disk-calls"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_STATE_DB_KB=2097152 STUB_STATE_FREE_KB=1048576 \
  "${INSTALL_DIR}/upgrade.sh" v4.2.0 --backup --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "upgrade.sh stops when the state volume's disk is short"
assert_contains "$out" "Docker volume arc_player-one-state): 1024 MB free, about 2560 MB needed." "short state disk says where and how much"
assert_not_contains "$(cat "${UPG_STATE}/docker.log")" "stop" "short state disk stops before any container is stopped"
assert_contains "$(cat "${INSTALL_DIR}/.env")" "ARC_VERSION=4.1.0" "short state disk leaves ARC_VERSION untouched"

# Room before the backup and not after it: the old stack is started again
: > "${UPG_STATE}/docker.log"
rm -f "${UPG_STATE}/state-disk-calls"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_STATE_DB_KB=2097152 STUB_STATE_FREE_KB=4194304 STUB_STATE_FREE_KB_AFTER=1048576 \
  "${INSTALL_DIR}/upgrade.sh" v4.2.0 --backup --backup-dir "${WORK_ROOT}/bkp-fills-disk" --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "upgrade.sh stops when the backup used up the state volume's disk"
assert_contains "$(tail -n 2 "${UPG_STATE}/docker.log")" "compose up -d" "a disk the backup filled restarts the old stack"
assert_contains "$(cat "${INSTALL_DIR}/.env")" "ARC_VERSION=4.1.0" "a disk the backup filled leaves ARC_VERSION untouched"
rm -f "${UPG_STATE}/state-disk-calls"

# Clean upgrade with backup: verify stop order (fold -> qdrant -> rest), no fastembed-cache, Fold notes link, perms
# Also seed Fold embedding provider values the operator added: the upgrade must keep them as written.
printf 'GOOGLE_API_KEY=upgrade-keeps-this-gemini-key\nOLLAMA_URL=http://host.docker.internal:11434\n' >> "${INSTALL_DIR}/.env" # secret-scan-ok: fake test value
: > "${UPG_STATE}/docker.log"
BACKUP_PARENT="${WORK_ROOT}/backups-clean"
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_PS_IDS="arc-fold-1 arc-qdrant-1 arc-gateway-1" \
  "${INSTALL_DIR}/upgrade.sh" v4.2.0 --backup --backup-dir "$BACKUP_PARENT" --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"

assert_contains "$out" "Arc upgraded cleanly: v4.1.0 -> v4.2.0" "upgrade.sh completes cleanly"
assert_contains "$out" "WARNING: This backup contains secrets (.env and your vault keyring)." "backup prints secrets warning"
assert_contains "$out" "https://github.com/1p-dev/fold-community/blob/v0.6.5/docs/releases/v0.6.5.md" "upgrade prints Fold Community release notes link"
assert_contains "$(cat "${INSTALL_DIR}/.env")" "ARC_VERSION=4.2.0" ".env updated to ARC_VERSION=4.2.0"
assert_contains "$(cat "${INSTALL_DIR}/.env")" "FOLD_VERSION=0.6.5" ".env updated FOLD_VERSION from versions.env"
assert_not_contains "$(cat "${INSTALL_DIR}/.env")" "FOLD_IMAGE=" "upgrade leaves FOLD_IMAGE unset by default"
assert_eq "$(grep -c '^GOOGLE_API_KEY=upgrade-keeps-this-gemini-key$' "${INSTALL_DIR}/.env")" "1" "upgrade keeps GOOGLE_API_KEY in .env unchanged" # secret-scan-ok: fake test value
assert_eq "$(grep -c '^OLLAMA_URL=http://host.docker.internal:11434$' "${INSTALL_DIR}/.env")" "1" "upgrade keeps OLLAMA_URL in .env unchanged"

# Verify stop order in docker.log: stop fold < stop qdrant < stop rest
stop_lines="$(grep 'compose.*stop' "${UPG_STATE}/docker.log")"
fold_line="$(printf '%s\n' "$stop_lines" | grep -n 'stop fold' | head -n1 | cut -d: -f1)"
qdrant_line="$(printf '%s\n' "$stop_lines" | grep -n 'stop qdrant' | head -n1 | cut -d: -f1)"
rest_line="$(printf '%s\n' "$stop_lines" | grep -n 'voice-bot stop$' | head -n1 | cut -d: -f1)"
if [[ -n "$fold_line" && -n "$qdrant_line" && -n "$rest_line" ]] && (( fold_line < qdrant_line && qdrant_line < rest_line )); then
  pass "backup stops fold first, then qdrant, then remaining services"
else
  fail "backup stop order wrong (fold=$fold_line qdrant=$qdrant_line rest=$rest_line)"
fi

BACKUP_DIR="$(find "$BACKUP_PARENT" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
assert_eq "$(stat -c '%a' "$BACKUP_DIR")" "700" "backup folder has mode 700"
assert_eq "$(stat -c '%a' "${BACKUP_DIR}/.env")" "600" "backup .env has mode 600"
assert_eq "$(stat -c '%a' "${BACKUP_DIR}/SHA256SUMS")" "600" "backup SHA256SUMS has mode 600"
if [[ ! -e "${BACKUP_DIR}/fastembed-cache.tar.gz" ]]; then
  pass "backup skips fastembed-cache volume"
else
  fail "backup unexpectedly included fastembed-cache"
fi
assert_contains "$(cat "${BACKUP_DIR}/SHA256SUMS")" ".env" "SHA256SUMS covers .env"
assert_contains "$(cat "${BACKUP_DIR}/SHA256SUMS")" "manifest.env" "SHA256SUMS covers manifest.env"
assert_contains "$(cat "${BACKUP_DIR}/SHA256SUMS")" "player-one-home.tar.gz" "SHA256SUMS covers player-one-home"
assert_contains "$(cat "${BACKUP_DIR}/SHA256SUMS")" "player-one-state.tar.gz" "SHA256SUMS covers player-one-state"
assert_contains "$(cat "${BACKUP_DIR}/SHA256SUMS")" "fold-data.tar.gz" "SHA256SUMS covers fold-data"
assert_contains "$(cat "${BACKUP_DIR}/SHA256SUMS")" "qdrant-data.tar.gz" "SHA256SUMS covers qdrant-data"
assert_contains "$(cat "${BACKUP_DIR}/SHA256SUMS")" "fold-secret.tar.gz" "backup carries fold-secret (Fold's token) beside fold-data"

# ============================================================================
# 4. restore.sh safety guards (missing keyring/state pair, missing Fold pair, corrupt checksum, incomplete, clean restore)
# ============================================================================

echo "=== 4. restore.sh safety guards and restore flow ==="

# 4a. Missing player-one-home (keyring) MUST be refused
BAD_NO_HOME="${WORK_ROOT}/bad-no-home"
cp -a "$BACKUP_DIR" "$BAD_NO_HOME"
rm -f "${BAD_NO_HOME}/player-one-home.tar.gz"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" "${INSTALL_DIR}/restore.sh" "$BAD_NO_HOME" --yes --skip-smoke 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "restore.sh refuses backup missing player-one-home (keyring)"
assert_contains "$out" 'missing required volume "player-one-home"' "missing player-one-home message"
assert_contains "$(cat "${INSTALL_DIR}/.env")" "ARC_VERSION=4.2.0" "failed restore leaves live .env untouched"

# 4b. Missing player-one-state (vault.db + SQLite DBs) MUST be refused
BAD_NO_STATE="${WORK_ROOT}/bad-no-state"
cp -a "$BACKUP_DIR" "$BAD_NO_STATE"
rm -f "${BAD_NO_STATE}/player-one-state.tar.gz"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" "${INSTALL_DIR}/restore.sh" "$BAD_NO_STATE" --yes --skip-smoke 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "restore.sh refuses backup missing player-one-state (vault.db)"
assert_contains "$out" 'missing required volume "player-one-state"' "missing player-one-state message"

# 4c. Missing qdrant-data in a Fold backup MUST be refused
BAD_NO_QDRANT="${WORK_ROOT}/bad-no-qdrant"
cp -a "$BACKUP_DIR" "$BAD_NO_QDRANT"
rm -f "${BAD_NO_QDRANT}/qdrant-data.tar.gz"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" "${INSTALL_DIR}/restore.sh" "$BAD_NO_QDRANT" --yes --skip-smoke 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "restore.sh refuses Fold backup missing qdrant-data"
assert_contains "$out" 'missing paired Fold volume "qdrant-data"' "missing qdrant-data message"

# 4d. Incomplete marker MUST be refused
BAD_INCOMPLETE="${WORK_ROOT}/bad-incomplete"
cp -a "$BACKUP_DIR" "$BAD_INCOMPLETE"
touch "${BAD_INCOMPLETE}/.incomplete"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" "${INSTALL_DIR}/restore.sh" "$BAD_INCOMPLETE" --yes --skip-smoke 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "restore.sh refuses .incomplete backup"

# 4e. Corrupt checksum MUST be refused
BAD_CORRUPT="${WORK_ROOT}/bad-corrupt"
cp -a "$BACKUP_DIR" "$BAD_CORRUPT"
printf 'tampered\n' >> "${BAD_CORRUPT}/.env"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" "${INSTALL_DIR}/restore.sh" "$BAD_CORRUPT" --yes --skip-smoke 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "restore.sh refuses checksum mismatch"
assert_contains "$out" "checksum verification failed" "corrupt checksum message"

# 4f. Pre-pull failure MUST abort before wiping volumes or overwriting .env
printf 'mutated-v2\n' > "${UPG_STATE}/volumes/arc_player-one-state/vault.db"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" STUB_COMPOSE_PULL_RC=1 \
  "${INSTALL_DIR}/restore.sh" "$BACKUP_DIR" --yes --skip-smoke 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "restore.sh aborts if image pre-pull fails"
assert_contains "$out" "Your current data and running installation were not changed." "pre-pull failure message"
assert_eq "$(cat "${UPG_STATE}/volumes/arc_player-one-state/vault.db")" "mutated-v2" "pre-pull failure leaves current volume untouched"

# 4g. Downgrade via upgrade.sh --restore with wrong target version MUST be refused
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" \
  "${INSTALL_DIR}/upgrade.sh" v4.0.0 --restore "$BACKUP_DIR" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "upgrade.sh --restore refuses version mismatch"
assert_contains "$out" "is from v4.1.0, not v4.0.0" "version mismatch message"

# 4h. Clean restore restores v4.1.0 .env and volume data bit-for-bit
printf 'fold_changed1_aftertheupgrade\n' > "${UPG_STATE}/volumes/arc_fold-secret/token" # secret-scan-ok: fake test value
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" \
  "${INSTALL_DIR}/restore.sh" "$BACKUP_DIR" --yes --skip-smoke 2>&1)"
assert_contains "$out" "Restore complete. Arc v4.1.0 is running at:" "restore.sh succeeds"
assert_contains "$(cat "${INSTALL_DIR}/.env")" "ARC_VERSION=4.1.0" "restore.sh restores ARC_VERSION=4.1.0"
assert_eq "$(cat "${UPG_STATE}/volumes/arc_player-one-state/vault.db")" "sqlite-v1" "restore.sh restores player-one-state data"
assert_eq "$(cat "${UPG_STATE}/volumes/arc_fold-data/fold.db-wal")" "wal-v1" "restore.sh restores fold.db-wal alongside fold.db"
assert_eq "$(cat "${UPG_STATE}/volumes/arc_fold-secret/token")" "fold_abcd1234_faketoken" "restore.sh restores fold-secret (Fold's token) with fold-data" # secret-scan-ok: fake test value

# 4h2. Non-default HTTP_PORT in backup .env is reflected in restore.sh's closing URL
BKP_PORT_NO_URL="${WORK_ROOT}/bkp-port-no-url"
cp -a "$BACKUP_DIR" "$BKP_PORT_NO_URL"
grep -v '^PLAYER_ONE_PUBLIC_URL=' "${BKP_PORT_NO_URL}/.env" | sed 's/^HTTP_PORT=.*/HTTP_PORT=9090/' > "${BKP_PORT_NO_URL}/.env.tmp"
mv "${BKP_PORT_NO_URL}/.env.tmp" "${BKP_PORT_NO_URL}/.env"
chmod 600 "${BKP_PORT_NO_URL}/.env"
(cd "$BKP_PORT_NO_URL" && sha256sum ./*.tar.gz .env docker-compose.yml versions.env manifest.env > SHA256SUMS)
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" \
  "${INSTALL_DIR}/restore.sh" "$BKP_PORT_NO_URL" --yes --skip-smoke 2>&1)"
assert_contains "$out" "Restore complete. Arc v4.1.0 is running at: http://localhost:9090" "4h2: restore.sh uses HTTP_PORT when PLAYER_ONE_PUBLIC_URL is unset"

BKP_PORT_DEFAULT_URL="${WORK_ROOT}/bkp-port-default-url"
cp -a "$BACKUP_DIR" "$BKP_PORT_DEFAULT_URL"
sed -i 's|^PLAYER_ONE_PUBLIC_URL=.*|PLAYER_ONE_PUBLIC_URL=http://localhost:8080|; s|^HTTP_PORT=.*|HTTP_PORT=9091|' "${BKP_PORT_DEFAULT_URL}/.env"
(cd "$BKP_PORT_DEFAULT_URL" && sha256sum ./*.tar.gz .env docker-compose.yml versions.env manifest.env > SHA256SUMS)
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" \
  "${INSTALL_DIR}/restore.sh" "$BKP_PORT_DEFAULT_URL" --yes --skip-smoke 2>&1)"
assert_contains "$out" "Restore complete. Arc v4.1.0 is running at: http://localhost:9091" "4h2: restore.sh uses non-default HTTP_PORT when PLAYER_ONE_PUBLIC_URL is still localhost:8080"

BKP_PORT_CUSTOM_URL="${WORK_ROOT}/bkp-port-custom-url"
cp -a "$BACKUP_DIR" "$BKP_PORT_CUSTOM_URL"
sed -i 's|^PLAYER_ONE_PUBLIC_URL=.*|PLAYER_ONE_PUBLIC_URL=https://arc.example.com|; s|^HTTP_PORT=.*|HTTP_PORT=9092|' "${BKP_PORT_CUSTOM_URL}/.env"
(cd "$BKP_PORT_CUSTOM_URL" && sha256sum ./*.tar.gz .env docker-compose.yml versions.env manifest.env > SHA256SUMS)
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" \
  "${INSTALL_DIR}/restore.sh" "$BKP_PORT_CUSTOM_URL" --yes --skip-smoke 2>&1)"
assert_contains "$out" "Restore complete. Arc v4.1.0 is running at: https://arc.example.com" "4h2: restore.sh preserves explicit public URL when behind a proxy on another HTTP_PORT"

BKP_PORT_ODD="${WORK_ROOT}/bkp-port-odd"
cp -a "$BACKUP_DIR" "$BKP_PORT_ODD"
grep -v '^PLAYER_ONE_PUBLIC_URL=' "${BKP_PORT_ODD}/.env" | sed 's/^HTTP_PORT=.*/HTTP_PORT=not-a-port/' > "${BKP_PORT_ODD}/.env.tmp"
mv "${BKP_PORT_ODD}/.env.tmp" "${BKP_PORT_ODD}/.env"
chmod 600 "${BKP_PORT_ODD}/.env"
(cd "$BKP_PORT_ODD" && sha256sum ./*.tar.gz .env docker-compose.yml versions.env manifest.env > SHA256SUMS)
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" \
  "${INSTALL_DIR}/restore.sh" "$BKP_PORT_ODD" --yes --skip-smoke 2>&1)"
assert_contains "$out" "Restore complete. Arc v4.1.0 is running at: http://localhost:8080" "4h2: restore.sh falls back to 8080 when HTTP_PORT is not numeric"
# Restore the original v4.1.0 .env for subsequent 4i tests
cp "${BACKUP_DIR}/.env" "${INSTALL_DIR}/.env"
chmod 600 "${INSTALL_DIR}/.env"

# 4i. Upgrade failure messages (with backup vs --no-backup) when smoke-check fails
cat > "${INSTALL_DIR}/smoke-check.sh" <<'EOF'
#!/usr/bin/env bash
exit 1
EOF
chmod +x "${INSTALL_DIR}/smoke-check.sh"

# Create a v4.2.0 tarball whose smoke-check fails too
TGZ_420_FAIL="${WORK_ROOT}/v4.2.0-fail.tar.gz"
FAIL_STAGE="${WORK_ROOT}/pkg-fail"
mkdir -p "${FAIL_STAGE}/arc-4.2.0/deploy"
cp "${DEPLOY_DIR}/docker-compose.yml" "${DEPLOY_DIR}/install.sh" "${DEPLOY_DIR}/upgrade.sh" "${DEPLOY_DIR}/restore.sh" "${FAIL_STAGE}/arc-4.2.0/deploy/"
printf '#!/usr/bin/env bash\nexit 1\n' > "${FAIL_STAGE}/arc-4.2.0/deploy/smoke-check.sh"
chmod +x "${FAIL_STAGE}/arc-4.2.0/deploy/smoke-check.sh"
printf 'ARC_VERSION=4.2.0\nFOLD_VERSION=0.6.5\nQDRANT_IMAGE=qdrant/qdrant:v1.13.6\nTRAEFIK_IMAGE=traefik:v3.6.25\nBACKUP_HELPER_IMAGE=alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab\n' > "${FAIL_STAGE}/arc-4.2.0/deploy/versions.env"
tar -czf "$TGZ_420_FAIL" -C "$FAIL_STAGE" "arc-4.2.0"

set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${INSTALL_DIR}/upgrade.sh" v4.2.0 --backup --backup-dir "${WORK_ROOT}/fail-bkp" --tarball-url "file://${TGZ_420_FAIL}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "upgrade.sh fails when smoke-check fails (with backup)"
assert_contains "$out" "./restore.sh ${WORK_ROOT}/fail-bkp/" "upgrade failure with backup prints exact restore command"

# Reset to 4.1.0 and test --no-backup failure message
cp "${BACKUP_DIR}/.env" "${INSTALL_DIR}/.env"
chmod 600 "${INSTALL_DIR}/.env"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${INSTALL_DIR}/upgrade.sh" v4.2.0 --no-backup --tarball-url "file://${TGZ_420_FAIL}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "upgrade.sh fails when smoke-check fails (--no-backup)"
assert_contains "$out" "No backup was taken before this upgrade." "upgrade failure without backup prints plain no-rollback text"

# ============================================================================
# 5. Extra edge-case coverage (pipe stdin, non-TTY, --upgrade, macOS Intel + brew,
#    Arc-only without Fold, custom FOLD_IMAGE preservation, missing fold-data,
#    validly-checksummed partial backup missing keyring)
# ============================================================================

echo "=== 5. Extra edge-case checks ==="

# 5a. Piped invocation (simulating curl ... | bash where BASH_SOURCE is empty)
out="$(ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  bash -s -- --dry-run --os linux --version v4.1.0 --install-docker --non-interactive --dir "${WORK_ROOT}/piped-dry" "${PROV[@]}" < "${DEPLOY_DIR}/install.sh" 2>&1)"
assert_contains "$out" "Arc installer (v4.1.0)" "piped install.sh runs cleanly without BASH_SOURCE"
assert_contains "$out" "ARC_VERSION=4.1.0" "piped install.sh pins ARC_VERSION"

# 5b. Non-TTY without --password exits 2 with clear guidance
set +e
out="$(PATH="$CLEAN_PATH" STUB_DOCKER_STATE="$DABS_STATE" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --non-interactive --install-docker --skip-smoke \
    --dir "${WORK_ROOT}/no-pw-inst" --tarball-url "file://${TGZ_410}" </dev/null 2>&1)"
rc=$?
set -e
assert_eq "$rc" "2" "non-interactive install without password exits 2"
assert_contains "$out" "Cannot prompt because no terminal is attached." "non-TTY refusal message"

# 5c. install.sh --upgrade delegates cleanly to upgrade.sh
cp "${BACKUP_DIR}/.env" "${INSTALL_DIR}/.env"
chmod 600 "${INSTALL_DIR}/.env"
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${DEPLOY_DIR}/install.sh" --upgrade v4.2.0 --dir "$INSTALL_DIR" --dry-run --tarball-url "file://${TGZ_420}" 2>&1)"
assert_contains "$out" "Arc upgrade: v4.1.0 -> v4.2.0" "install.sh --upgrade delegates to upgrade.sh"

# 5d. macOS Intel (x86_64) with Homebrew already present skips Homebrew install
out="$(ARC_INSTALL_ARCH_OVERRIDE=amd64 ARC_INSTALL_ASSUME_BREW=1 ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os macos --version v4.1.0 --install-docker --non-interactive --dir "${WORK_ROOT}/mac-intel" "${PROV[@]}" 2>&1)"
assert_not_contains "$out" "Homebrew/install/HEAD/install.sh" "macOS dry-run skips Homebrew install when brew exists"
assert_contains "$out" "colima start --cpu 4 --memory 8 --arch x86_64" "macOS Intel dry-run uses --arch x86_64"

# 5e. Explicit FOLD_IMAGE override is preserved across upgrade.sh while FOLD_VERSION still pins cleanly
cp "${BACKUP_DIR}/.env" "${INSTALL_DIR}/.env"
chmod 600 "${INSTALL_DIR}/.env"
printf 'FOLD_IMAGE=registry.example.com/custom/fold:9.9.9\n' >> "${INSTALL_DIR}/.env"
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${INSTALL_DIR}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
assert_contains "$(cat "${INSTALL_DIR}/.env")" "FOLD_IMAGE=registry.example.com/custom/fold:9.9.9" "upgrade.sh preserves explicit FOLD_IMAGE override"
assert_contains "$(cat "${INSTALL_DIR}/.env")" "FOLD_VERSION=0.6.5" "upgrade.sh updates FOLD_VERSION from versions.env"
assert_contains "$(cat "${INSTALL_DIR}/.env")" "ARC_VERSION=4.2.0" "upgrade.sh still updates ARC_VERSION with FOLD_IMAGE override"

# 5e2. upgrade.sh refuses FOLD_VERSION=latest in versions.env
TGZ_BAD_FOLD="${WORK_ROOT}/v4.3.0-badfold.tar.gz"
make_release_tarball "4.3.0" "$TGZ_BAD_FOLD" "latest"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${INSTALL_DIR}/upgrade.sh" v4.3.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_BAD_FOLD}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "2" "upgrade.sh refuses FOLD_VERSION=latest in versions.env"

# 5f. Arc-only install from before Fold was always on (simulated: Fold lines removed
#     from .env) -> upgrade stops without a provider -> upgrade with a provider flag
#     brings Fold in -> restore works without fold-data/qdrant-data
ARCONLY_STATE="${WORK_ROOT}/arconly-state"
ARCONLY_BIN="${WORK_ROOT}/arconly-bin"
make_docker_stub "$ARCONLY_BIN" "$ARCONLY_STATE"
mkdir -p "${ARCONLY_STATE}/volumes/arc_player-one-home/vault-keys"
printf '{"key":"arconly"}\n' > "${ARCONLY_STATE}/volumes/arc_player-one-home/vault-keys/keyring.json"
mkdir -p "${ARCONLY_STATE}/volumes/arc_player-one-state"
printf 'arc-only-v1\n' > "${ARCONLY_STATE}/volumes/arc_player-one-state/vault.db"

ARCONLY_DIR="${WORK_ROOT}/inst-arconly"
out="$(PATH="${ARCONLY_BIN}:$PATH" STUB_DOCKER_STATE="$ARCONLY_STATE" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$ARCONLY_DIR" --tarball-url "file://${TGZ_410}" --password-file "$PW_FILE" 2>&1)"
assert_contains "$out" "Arc v4.1.0 is running" "install for the Arc-only upgrade checks succeeds"
# An Arc-only .env from before: no Fold lines and no embedding provider.
grep -Ev '^(# Fold|FOLD_|QDRANT_IMAGE=|GOOGLE_API_KEY=|# Google Gemini)' "${ARCONLY_DIR}/.env" > "${ARCONLY_DIR}/.env.arconly"
mv -f "${ARCONLY_DIR}/.env.arconly" "${ARCONLY_DIR}/.env"
chmod 600 "${ARCONLY_DIR}/.env"
assert_not_contains "$(cat "${ARCONLY_DIR}/.env")" "FOLD_" "Arc-only .env has no Fold lines"

# Without a provider the upgrade stops before anything changes.
arconly_env_before="$(sha256sum "${ARCONLY_DIR}/.env" | awk '{print $1}')"
: > "${ARCONLY_STATE}/docker.log"
set +e
out="$(PATH="${ARCONLY_BIN}:$PATH" STUB_DOCKER_STATE="$ARCONLY_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${ARCONLY_DIR}/upgrade.sh" v4.2.0 --backup --backup-dir "${WORK_ROOT}/bkp-arconly" --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "2" "upgrade without an embedding provider stops"
assert_contains "$out" "this Arc has no embedding provider for its memory search (Fold), so the upgrade stops here. Nothing was changed." "upgrade names the missing provider"
assert_contains "$out" "./upgrade.sh 4.2.0 --fold-gemini-key-file <path>   (a free key: https://aistudio.google.com/apikey)" "upgrade names the flag to add one"
assert_eq "$(sha256sum "${ARCONLY_DIR}/.env" | awk '{print $1}')" "$arconly_env_before" "upgrade without a provider leaves .env untouched"
assert_not_contains "$(cat "${ARCONLY_STATE}/docker.log")" "pull" "upgrade without a provider pulls nothing"
assert_not_contains "$(cat "${ARCONLY_STATE}/docker.log")" "stop" "upgrade without a provider stops nothing"
if [[ ! -e "${WORK_ROOT}/bkp-arconly" ]]; then
  pass "upgrade without a provider takes no backup"
else
  fail "upgrade without a provider took a backup"
fi

out="$(PATH="${ARCONLY_BIN}:$PATH" STUB_DOCKER_STATE="$ARCONLY_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${ARCONLY_DIR}/upgrade.sh" v4.2.0 --backup --backup-dir "${WORK_ROOT}/bkp-arconly" --skip-smoke --tarball-url "file://${TGZ_420}" \
  --fold-ollama-url http://host.docker.internal:11434/ 2>&1)"
assert_contains "$out" "Arc upgraded cleanly: v4.1.0 -> v4.2.0" "Arc-only upgrade with a provider flag succeeds"
assert_contains "$out" "Fold Community: not installed -> v0.6.5" "Arc-only upgrade says Fold comes in"
assert_eq "$(grep -c '^OLLAMA_URL=http://host.docker.internal:11434$' "${ARCONLY_DIR}/.env")" "1" "upgrade writes the provider flag to .env"
assert_contains "$(cat "${ARCONLY_DIR}/.env")" "FOLD_VERSION=0.6.5" "Arc-only upgrade pins FOLD_VERSION"
assert_not_contains "$(cat "${ARCONLY_DIR}/.env")" "FOLD_TOKEN=" "Arc-only upgrade adds no FOLD_TOKEN (the gateway makes one)"
assert_eq "$(stat -c '%a' "${ARCONLY_DIR}/.env")" "600" "upgrade keeps .env at mode 600"

ARCONLY_BKP="$(find "${WORK_ROOT}/bkp-arconly" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
out="$(PATH="${ARCONLY_BIN}:$PATH" STUB_DOCKER_STATE="$ARCONLY_STATE" \
  "${ARCONLY_DIR}/restore.sh" "$ARCONLY_BKP" --yes --skip-smoke 2>&1)"
assert_contains "$out" "Restore complete. Arc v4.1.0 is running" "Arc-only restore succeeds without Fold volumes"

# 5g. Missing fold-data when qdrant-data is present MUST be refused
BAD_NO_FOLD="${WORK_ROOT}/bad-no-fold"
cp -a "$BACKUP_DIR" "$BAD_NO_FOLD"
rm -f "${BAD_NO_FOLD}/fold-data.tar.gz"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" "${INSTALL_DIR}/restore.sh" "$BAD_NO_FOLD" --yes --skip-smoke 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "restore.sh refuses Fold backup missing fold-data"
assert_contains "$out" 'missing paired Fold volume "fold-data"' "missing fold-data message"

# 5h. Validly-checksummed partial backup (player-one-home omitted from manifest.env AND SHA256SUMS) MUST STILL be refused
BAD_CRAFTED="${WORK_ROOT}/bad-crafted-no-keyring"
cp -a "$ARCONLY_BKP" "$BAD_CRAFTED"
rm -f "${BAD_CRAFTED}/player-one-home.tar.gz"
sed -i 's/VOLUMES_INCLUDED=.*/VOLUMES_INCLUDED=player-one-state/' "${BAD_CRAFTED}/manifest.env"
(cd "$BAD_CRAFTED" && sha256sum player-one-state.tar.gz .env docker-compose.yml versions.env manifest.env > SHA256SUMS)
set +e
out="$(PATH="${ARCONLY_BIN}:$PATH" STUB_DOCKER_STATE="$ARCONLY_STATE" "${ARCONLY_DIR}/restore.sh" "$BAD_CRAFTED" --yes --skip-smoke 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "restore.sh refuses validly-checksummed partial backup missing player-one-home"
assert_contains "$out" 'missing required volume "player-one-home"' "crafted partial backup refusal message"

# ============================================================================
# 6. Latest-release API lookup, unreachable API error, and piped TTY / no-TTY checks
# ============================================================================

echo "=== 6. Latest-release API lookup and piped TTY / no-TTY checks ==="

# Start a tiny local HTTP server simulating GitHub Releases API + release archive download.
MOCK_WWW="${WORK_ROOT}/mock-www"
mkdir -p "${MOCK_WWW}/repos/1p-dev/arc/releases" "${MOCK_WWW}/1p-dev/arc/archive/refs/tags"
printf '{"tag_name": "v4.1.0"}\n' > "${MOCK_WWW}/repos/1p-dev/arc/releases/latest"
cp "$TGZ_410" "${MOCK_WWW}/1p-dev/arc/archive/refs/tags/v4.1.0.tar.gz"
cp "$TGZ_420" "${MOCK_WWW}/1p-dev/arc/archive/refs/tags/v4.2.0.tar.gz"

MOCK_PORT_FILE="${WORK_ROOT}/mock.port"
python3 - "$MOCK_WWW" "$MOCK_PORT_FILE" <<'PY' &
import http.server, os, socketserver, sys
root, port_file = sys.argv[1], sys.argv[2]
os.chdir(root)
class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass
httpd = socketserver.TCPServer(("127.0.0.1", 0), QuietHandler)
with open(port_file, "w") as fh:
    fh.write(str(httpd.server_address[1]))
httpd.serve_forever()
PY
MOCK_HTTP_PID=$!

cleanup_with_http() {
  kill "$MOCK_HTTP_PID" >/dev/null 2>&1 || true
  rm -rf "$WORK_ROOT"
}
trap cleanup_with_http EXIT INT TERM

for _ in $(seq 1 30); do
  [[ -s "$MOCK_PORT_FILE" ]] && break
  sleep 0.1
done
MOCK_PORT="$(cat "$MOCK_PORT_FILE")"
MOCK_BASE="http://127.0.0.1:${MOCK_PORT}"

# 6a. Latest-release lookup without --version resolves v4.1.0 and pins ARC_VERSION=4.1.0 (never latest)
API_INST_DIR="${WORK_ROOT}/inst-api-latest"
out="$(PATH="${ARCONLY_BIN}:$PATH" STUB_DOCKER_STATE="$ARCONLY_STATE" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  bash -s -- --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$API_INST_DIR" \
    --api-base-url "$MOCK_BASE" \
    --release-base-url "$MOCK_BASE" \
    --password-file "$PW_FILE" < "${DEPLOY_DIR}/install.sh" 2>&1)"
assert_contains "$out" "Arc v4.1.0 is running" "piped install without --version resolves latest release from API"
assert_contains "$(cat "${API_INST_DIR}/.env")" "ARC_VERSION=4.1.0" "latest-release install pins exact ARC_VERSION=4.1.0 in .env"
assert_not_contains "$(cat "${API_INST_DIR}/.env")" "ARC_VERSION=latest" ".env never contains ARC_VERSION=latest"

# 6b. Re-running piped installer when latest moves to v4.2.0 never overwrites .env and points to upgrade.sh v4.2.0
printf '{"tag_name": "v4.2.0"}\n' > "${MOCK_WWW}/repos/1p-dev/arc/releases/latest"
out="$(PATH="${ARCONLY_BIN}:$PATH" STUB_DOCKER_STATE="$ARCONLY_STATE" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  bash -s -- --non-interactive --skip-smoke \
    --dir "$API_INST_DIR" \
    --api-base-url "$MOCK_BASE" \
    --release-base-url "$MOCK_BASE" < "${DEPLOY_DIR}/install.sh" 2>&1)"
assert_contains "$out" "Your existing .env file will not be overwritten." "re-run with newer latest release keeps .env"
assert_contains "$out" "./upgrade.sh v4.2.0" "re-run points to upgrade.sh with resolved latest version"

# Reset mock latest back to v4.1.0 for TTY tests
printf '{"tag_name": "v4.1.0"}\n' > "${MOCK_WWW}/repos/1p-dev/arc/releases/latest"

# 6c. Unreachable releases API prints clear error naming --version
set +e
out="$(PATH="${ARCONLY_BIN}:$PATH" STUB_DOCKER_STATE="$ARCONLY_STATE" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  bash -s -- --non-interactive --dir "${WORK_ROOT}/inst-unreachable" \
    --api-base-url "http://127.0.0.1:1" < "${DEPLOY_DIR}/install.sh" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "unreachable releases API exits 1"
assert_contains "$out" "Could not check the latest Arc release from GitHub." "unreachable API error header"
assert_contains "$out" "--version" "unreachable API error names --version"

# 6d. Piped install with NO TTY (setsid detaches controlling terminal) refuses cleanly and points to --non-interactive
set +e
out="$(setsid -w env PATH="${ARCONLY_BIN}:$PATH" STUB_DOCKER_STATE="$ARCONLY_STATE" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  bash -s -- --dir "${WORK_ROOT}/inst-notty" --api-base-url "$MOCK_BASE" --release-base-url "$MOCK_BASE" \
    --skip-smoke < "${DEPLOY_DIR}/install.sh" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "2" "piped install without controlling TTY exits 2"
assert_contains "$out" "Cannot prompt because no terminal is attached." "piped no-TTY prints clear error"
assert_contains "$out" "--non-interactive" "piped no-TTY points to --non-interactive"

# 6e-6g. Piped install WITH a real TTY via `script` reads prompts from /dev/tty while stdin is the script.
# Run the three `script` flows in parallel to stay well within the suite time budget.
PIPED_TTY_DIR="${WORK_ROOT}/inst-piped-tty"
PIPED_TTY_FOLD_DIR="${WORK_ROOT}/inst-piped-tty-fold"
PIPED_TTY_OR_DIR="${WORK_ROOT}/inst-piped-tty-openrouter"
if command -v script >/dev/null 2>&1; then
  tty_driver_cmd="cat '${DEPLOY_DIR}/install.sh' | env PATH='${ARCONLY_BIN}:$PATH' STUB_DOCKER_STATE='${ARCONLY_STATE}' ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 bash -s -- --api-base-url '${MOCK_BASE}' --release-base-url '${MOCK_BASE}' --skip-smoke"

  # 6e: Ollama (Enter, 9, then 3)
  (
    {
      sleep 0.4; printf '%s\n' "$PIPED_TTY_DIR"
      sleep 0.6; printf 'bob\n'
      sleep 2; printf 'tty-secret-99\n'
      sleep 2; printf 'tty-secret-99\n'
      sleep 2; printf 'http://localhost:8080\n'
      sleep 2; printf '\n'
      sleep 2; printf '9\n'
      sleep 2; printf '3\n'
      sleep 2; printf '\n'
      sleep 2; printf 'n\n'
    } | script -qec "$tty_driver_cmd" /dev/null > "${WORK_ROOT}/tty-6e.out" 2>&1
  ) &
  pid_6e=$!

  # 6f: Gemini (empty key retried, then hidden key)
  (
    {
      sleep 0.4; printf '%s\n' "$PIPED_TTY_FOLD_DIR"
      sleep 0.6; printf 'bob\n'
      sleep 2; printf 'tty-secret-99\n'
      sleep 2; printf 'tty-secret-99\n'
      sleep 2; printf 'http://localhost:8080\n'
      sleep 2; printf '1\n'
      sleep 2; printf '\n'
      sleep 2; printf 'tty-gemini-key-77\n'
      sleep 2; printf 'n\n'
    } | script -qec "$tty_driver_cmd" /dev/null > "${WORK_ROOT}/tty-6f.out" 2>&1
  ) & # secret-scan-ok: fake test value
  pid_6f=$!

  # 6g: OpenRouter (hidden key)
  (
    {
      sleep 0.4; printf '%s\n' "$PIPED_TTY_OR_DIR"
      sleep 0.6; printf 'bob\n'
      sleep 2; printf 'tty-secret-99\n'
      sleep 2; printf 'tty-secret-99\n'
      sleep 2; printf 'http://localhost:8080\n'
      sleep 2; printf '2\n'
      sleep 2; printf 'tty-openrouter-key-55\n'
      sleep 2; printf 'n\n'
    } | script -qec "$tty_driver_cmd" /dev/null > "${WORK_ROOT}/tty-6g.out" 2>&1
  ) & # secret-scan-ok: fake test value
  pid_6g=$!

  # Prompt-synchronised PTY driver for 6h-6m: opens a real controlling TTY (/dev/tty),
  # replies as soon as each prompt appears (no blind sleeps), and fails fast (rc=124)
  # if an unbounded loop ever hangs past the 5 s timeout.
  cat > "${WORK_ROOT}/pty-drive.py" <<'PY'
import fcntl, json, os, pty, select, signal, subprocess, sys, termios, time

mode = sys.argv[1]      # "eof" | "hold" | "wait"
timeout_s = float(sys.argv[2])
steps = json.loads(sys.argv[3])
cmd = sys.argv[4]

master, slave = pty.openpty()

def preexec():
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)

proc = subprocess.Popen(
    ["bash", "-c", cmd],
    stdin=subprocess.DEVNULL,
    stdout=slave,
    stderr=slave,
    preexec_fn=preexec,
    close_fds=True,
)
os.close(slave)

buf = bytearray()
step_idx = 0
eof_sent_at = None
eof_count = 0
deadline = time.monotonic() + timeout_s
timed_out = False

while True:
    now = time.monotonic()
    if now >= deadline:
        timed_out = True
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        break
    r, _, _ = select.select([master], [], [], min(0.05, deadline - now))
    if r:
        try:
            chunk = os.read(master, 4096)
        except OSError:
            chunk = b""
        if not chunk:
            break
        buf.extend(chunk)
    text = buf.decode("utf-8", "replace")
    while step_idx < len(steps):
        needle, reply = steps[step_idx]
        seen_before = sum(1 for n, _ in steps[:step_idx] if n == needle)
        if text.count(needle) > seen_before:
            if reply:
                os.write(master, reply.encode("utf-8"))
            step_idx += 1
        else:
            break
    if step_idx == len(steps) and mode == "eof":
        if eof_sent_at is None or (eof_count < 2 and now - eof_sent_at >= 0.1):
            try:
                os.write(master, b"\x04")
            except OSError:
                pass
            eof_sent_at = now
            eof_count += 1
    if proc.poll() is not None:
        while True:
            r2, _, _ = select.select([master], [], [], 0.05)
            if not r2:
                break
            try:
                c = os.read(master, 4096)
            except OSError:
                break
            if not c:
                break
            buf.extend(c)
        break

os.close(master)
rc = 124 if timed_out else proc.wait()
sys.stdout.buffer.write(buf)
sys.stdout.buffer.flush()
sys.exit(rc)
PY

  pty_case_pids=()
  start_pty_case() {
    local name="$1" mode="$2" steps_json="$3" install_dir="$4"
    shift 4
    local cmd
    cmd="cat '${DEPLOY_DIR}/install.sh' | env PATH='${ARCONLY_BIN}:$PATH' STUB_DOCKER_STATE='${ARCONLY_STATE}' ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 bash -s -- --version v4.1.0 --tarball-url 'file://${TGZ_410}' --dir '${install_dir}' --username bob --url http://localhost:8080 --skip-smoke"
    local arg
    for arg in "$@"; do
      cmd="${cmd} $(printf '%q' "$arg")"
    done
    (
      set +e
      python3 "${WORK_ROOT}/pty-drive.py" "$mode" 5 "$steps_json" "$cmd" > "${WORK_ROOT}/pty-${name}.out" 2>&1
      printf '%s' "$?" > "${WORK_ROOT}/pty-${name}.rc"
    ) &
    pty_case_pids+=("$!")
  }

  EOF_MENU_DIR="${WORK_ROOT}/inst-eof-menu"
  BAD3_MENU_DIR="${WORK_ROOT}/inst-bad3-menu"
  EOF_KEY_DIR="${WORK_ROOT}/inst-eof-key"
  BAD3_KEY_DIR="${WORK_ROOT}/inst-bad3-key"
  EOF_OLLAMA_DIR="${WORK_ROOT}/inst-eof-ollama"
  BAD3_OLLAMA_DIR="${WORK_ROOT}/inst-bad3-ollama"
  EOF_PW_DIR="${WORK_ROOT}/inst-eof-pw"
  EOF_PW2_DIR="${WORK_ROOT}/inst-eof-pw2"
  BAD3_PW_DIR="${WORK_ROOT}/inst-bad3-pw"
  RETRY_OLLAMA_DIR="${WORK_ROOT}/inst-retry-ollama"
  RETRY_PW_DIR="${WORK_ROOT}/inst-retry-pw"
  EOF_VOICE_DIR="${WORK_ROOT}/inst-eof-voice"

  start_pty_case eof_menu eof '[["Choice [1/2/3]:",""]]' "$EOF_MENU_DIR" --no-voice --password-file "$PW_FILE"
  start_pty_case bad3_menu hold '[["Choice [1/2/3]:","9\n"],["Choice [1/2/3]:","x\n"],["Choice [1/2/3]:","\n"]]' "$BAD3_MENU_DIR" --no-voice --password-file "$PW_FILE"
  start_pty_case eof_key eof '[["Choice [1/2/3]:","1\n"],["Gemini API key (input hidden):",""]]' "$EOF_KEY_DIR" --no-voice --password-file "$PW_FILE"
  start_pty_case bad3_key hold '[["Choice [1/2/3]:","2\n"],["OpenRouter API key","\n"],["OpenRouter API key","\n"],["OpenRouter API key","\n"]]' "$BAD3_KEY_DIR" --no-voice --password-file "$PW_FILE"
  start_pty_case eof_ollama eof '[["Choice [1/2/3]:","3\n"],["Ollama URL [",""]]' "$EOF_OLLAMA_DIR" --no-voice --password-file "$PW_FILE"
  start_pty_case bad3_ollama hold '[["Choice [1/2/3]:","3\n"],["Ollama URL [","not-a-url\n"],["Ollama URL [","ftp://bad\n"],["Ollama URL [","bad;cmd\n"]]' "$BAD3_OLLAMA_DIR" --no-voice --password-file "$PW_FILE"
  start_pty_case eof_pw eof '[["Operator password (input hidden):",""]]' "$EOF_PW_DIR" --no-voice "${PROV[@]}"
  start_pty_case eof_pw2 eof '[["Operator password (input hidden):","pw-one\n"],["Confirm operator password:",""]]' "$EOF_PW2_DIR" --no-voice "${PROV[@]}"
  start_pty_case bad3_pw hold '[["Operator password (input hidden):","\n"],["Operator password (input hidden):","pw-one\n"],["Confirm operator password:","pw-two\n"],["Operator password (input hidden):","\n"]]' "$BAD3_PW_DIR" --no-voice "${PROV[@]}"
  start_pty_case retry_ollama wait '[["Choice [1/2/3]:","3\n"],["Ollama URL [","not-a-url\n"],["Ollama URL [","ftp://bad\n"],["Ollama URL [","http://127.0.0.1:9/\n"]]' "$RETRY_OLLAMA_DIR" --no-voice --password-file "$PW_FILE"
  start_pty_case retry_pw wait '[["Operator password (input hidden):","\n"],["Operator password (input hidden):","pw-one\n"],["Confirm operator password:","pw-two\n"],["Operator password (input hidden):","pw-final\n"],["Confirm operator password:","pw-final\n"]]' "$RETRY_PW_DIR" --no-voice "${PROV[@]}"
  start_pty_case eof_voice eof '[["Add real-time voice calls? [y/N]",""]]' "$EOF_VOICE_DIR" --password-file "$PW_FILE" "${PROV[@]}"

  # Step 4 EOF on "Run the upgrade now?" when .env already exists (uses API_INST_DIR at v4.1.0).
  api_env_sha_before="$(sha256sum "${API_INST_DIR}/.env" | awk '{print $1}')"
  (
    set +e
    upg_eof_cmd="cat '${DEPLOY_DIR}/install.sh' | env PATH='${ARCONLY_BIN}:$PATH' STUB_DOCKER_STATE='${ARCONLY_STATE}' ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 bash -s -- --version v4.2.0 --dir '${API_INST_DIR}' --skip-smoke"
    python3 "${WORK_ROOT}/pty-drive.py" eof 5 '[["Run the upgrade now",""]]' "$upg_eof_cmd" > "${WORK_ROOT}/pty-eof_upgrade.out" 2>&1
    printf '%s' "$?" > "${WORK_ROOT}/pty-eof_upgrade.rc"
  ) &
  pty_case_pids+=("$!")

  wait "$pid_6e" "$pid_6f" "$pid_6g" "${pty_case_pids[@]}"

  # 6e assertions
  out="$(cat "${WORK_ROOT}/tty-6e.out")"
  assert_contains "$out" "Arc v4.1.0 is running at: http://localhost:8080" "piped install with real TTY (script) completes interactively"
  assert_contains "$(cat "${PIPED_TTY_DIR}/.env")" "ARC_VERSION=4.1.0" "piped TTY install pins ARC_VERSION=4.1.0"
  assert_contains "$(cat "${PIPED_TTY_DIR}/.env")" "PLAYER_ONE_SEED_USERNAME=bob" "piped TTY install captures username from /dev/tty"
  assert_contains "$(cat "${PIPED_TTY_DIR}/.env")" "PLAYER_ONE_SEED_PASSWORD=tty-secret-99" "piped TTY install captures hidden password from /dev/tty"
  assert_not_contains "$out" "Add Fold Community" "interactive install no longer asks whether to add Fold"
  assert_contains "$out" "Arc's memory search (Fold) needs an embedding provider" "interactive install always shows the provider menu"
  assert_contains "$out" "1) A Google Gemini API key (free tier; sends your text to Google)" "menu offers a Gemini key first, saying it sends text to Google"
  assert_contains "$out" "2) An OpenRouter API key (paid; sends your text to OpenRouter)" "menu offers an OpenRouter key"
  assert_contains "$out" "3) Your own Ollama (vectors are made on your machines; you run it and pull the model)" "menu offers the person's own Ollama"
  assert_not_contains "$out" "Skip" "menu has no skip"
  assert_not_contains "$out" "OpenAI" "menu does not offer OpenAI"
  assert_eq "$(grep -c 'Please enter 1, 2 or 3.' <<< "$out")" "2" "an empty and an unknown answer are both asked again"
  assert_contains "$out" "ollama pull nomic-embed-text" "Ollama choice says to pull the model"
  assert_eq "$(grep -c '^OLLAMA_URL=http://host.docker.internal:11434$' "${PIPED_TTY_DIR}/.env")" "1" "Ollama choice writes the default URL"
  assert_not_contains "$(cat "${PIPED_TTY_DIR}/.env")" "GOOGLE_API_KEY=" "Ollama choice writes no Gemini key"
  assert_not_contains "$(cat "${PIPED_TTY_DIR}/.env")" "OPENROUTER_API_KEY=" "Ollama choice writes no OpenRouter key"
  assert_contains "$out" "Memory search (Fold) is part of Arc; it uses your Ollama at http://host.docker.internal:11434 for embeddings." "summary names the Ollama URL"

  # 6f assertions
  out="$(cat "${WORK_ROOT}/tty-6f.out")"
  assert_contains "$out" "1. Open https://aistudio.google.com/apikey and sign in with a Google account." "Gemini steps give the direct link"
  assert_contains "$out" '2. Click "Create API key", then copy the key.' "Gemini steps say how to make the key"
  assert_contains "$out" "The free tier costs nothing; its limits are shown in AI Studio." "Gemini steps state the free tier"
  assert_contains "$out" "tier Google may use what you send to improve its products." "Gemini steps say what Google may do with the text"
  assert_contains "$out" "A key is needed. Paste it, or press Ctrl+C to stop." "an empty Gemini key is asked again"
  assert_contains "$(cat "${PIPED_TTY_FOLD_DIR}/.env")" "GOOGLE_API_KEY=tty-gemini-key-77" "interactive Gemini key written to .env" # secret-scan-ok: fake test value
  assert_not_contains "$(cat "${PIPED_TTY_FOLD_DIR}/.env")" "OLLAMA_URL=" "Gemini choice writes no Ollama URL"
  assert_not_contains "$out" "tty-gemini-key-77" "interactive Gemini key input is hidden" # secret-scan-ok: fake test value
  assert_contains "$out" "Memory search (Fold) is part of Arc; it uses Google Gemini for embeddings." "summary names Gemini"

  # 6g assertions
  out="$(cat "${WORK_ROOT}/tty-6g.out")"
  assert_contains "$out" "OpenRouter API key from https://openrouter.ai/keys (input hidden):" "OpenRouter choice asks for its key with the link"
  assert_contains "$(cat "${PIPED_TTY_OR_DIR}/.env")" "OPENROUTER_API_KEY=tty-openrouter-key-55" "interactive OpenRouter key written to .env" # secret-scan-ok: fake test value
  assert_not_contains "$(cat "${PIPED_TTY_OR_DIR}/.env")" "GOOGLE_API_KEY=" "OpenRouter choice writes no Gemini key"
  assert_not_contains "$out" "tty-openrouter-key-55" "interactive OpenRouter key input is hidden" # secret-scan-ok: fake test value

  # 6h. EOF on the provider menu: exits 2 promptly with clear unattended guidance and writes no .env.
  rc="$(cat "${WORK_ROOT}/pty-eof_menu.rc")"; out="$(cat "${WORK_ROOT}/pty-eof_menu.out")"
  assert_eq "$rc" "2" "6h: EOF on provider menu exits 2 promptly (no hang)"
  assert_contains "$out" "Input ended before an answer was given; stopping without writing .env." "6h: EOF on provider menu prints clear stop message"
  assert_contains "$out" "--non-interactive" "6h: EOF on provider menu names --non-interactive"
  assert_contains "$out" "--fold-gemini-key-file" "6h: EOF on provider menu names --fold-gemini-key-file"
  assert_contains "$out" "--fold-openrouter-key-file" "6h: EOF on provider menu names --fold-openrouter-key-file"
  assert_contains "$out" "--fold-ollama-url" "6h: EOF on provider menu names --fold-ollama-url"
  assert_eq "$([[ -e "${EOF_MENU_DIR}/.env" ]] && echo exists || echo absent)" "absent" "6h: EOF on provider menu writes no .env"

  # 6i. 3 invalid menu answers in a row: exits 2 without waiting for EOF (no infinite loop).
  rc="$(cat "${WORK_ROOT}/pty-bad3_menu.rc")"; out="$(cat "${WORK_ROOT}/pty-bad3_menu.out")"
  assert_eq "$rc" "2" "6i: 3 invalid menu answers exit 2 promptly (no hang)"
  assert_contains "$out" "Too many invalid answers; stopping without writing .env." "6i: 3 invalid menu answers print clear stop message"
  assert_contains "$out" "--non-interactive" "6i: 3 invalid menu answers name --non-interactive"
  assert_contains "$out" "--fold-gemini-key-file" "6i: 3 invalid menu answers name --fold-* flags"
  assert_eq "$([[ -e "${BAD3_MENU_DIR}/.env" ]] && echo exists || echo absent)" "absent" "6i: 3 invalid menu answers write no .env"

  # 6j. EOF and 3 invalid answers on the key prompt and on the Ollama URL prompt.
  rc="$(cat "${WORK_ROOT}/pty-eof_key.rc")"; out="$(cat "${WORK_ROOT}/pty-eof_key.out")"
  assert_eq "$rc" "2" "6j: EOF on Gemini key prompt exits 2 promptly"
  assert_contains "$out" "Input ended before an answer was given; stopping without writing .env." "6j: EOF on key prompt prints stop message"
  assert_eq "$([[ -e "${EOF_KEY_DIR}/.env" ]] && echo exists || echo absent)" "absent" "6j: EOF on key prompt writes no .env"

  rc="$(cat "${WORK_ROOT}/pty-bad3_key.rc")"; out="$(cat "${WORK_ROOT}/pty-bad3_key.out")"
  assert_eq "$rc" "2" "6j: 3 empty key answers exit 2 promptly"
  assert_contains "$out" "Too many invalid answers; stopping without writing .env." "6j: 3 empty key answers print stop message"
  assert_eq "$([[ -e "${BAD3_KEY_DIR}/.env" ]] && echo exists || echo absent)" "absent" "6j: 3 empty key answers write no .env"

  rc="$(cat "${WORK_ROOT}/pty-eof_ollama.rc")"; out="$(cat "${WORK_ROOT}/pty-eof_ollama.out")"
  assert_eq "$rc" "2" "6j: EOF on Ollama URL prompt exits 2 promptly"
  assert_contains "$out" "Input ended before an answer was given; stopping without writing .env." "6j: EOF on Ollama URL prompt prints stop message"
  assert_contains "$out" "--fold-ollama-url" "6j: EOF on Ollama URL prompt names --fold-ollama-url"
  assert_eq "$([[ -e "${EOF_OLLAMA_DIR}/.env" ]] && echo exists || echo absent)" "absent" "6j: EOF on Ollama URL prompt writes no .env"

  rc="$(cat "${WORK_ROOT}/pty-bad3_ollama.rc")"; out="$(cat "${WORK_ROOT}/pty-bad3_ollama.out")"
  assert_eq "$rc" "2" "6j: 3 invalid Ollama URLs exit 2 promptly"
  assert_contains "$out" "Too many invalid answers; stopping without writing .env." "6j: 3 invalid Ollama URLs print stop message"
  assert_eq "$([[ -e "${BAD3_OLLAMA_DIR}/.env" ]] && echo exists || echo absent)" "absent" "6j: 3 invalid Ollama URLs write no .env"

  # 6k. EOF on password, EOF on password confirmation, and 3 invalid password attempts.
  rc="$(cat "${WORK_ROOT}/pty-eof_pw.rc")"; out="$(cat "${WORK_ROOT}/pty-eof_pw.out")"
  assert_eq "$rc" "2" "6k: EOF on operator password prompt exits 2 promptly"
  assert_contains "$out" "Input ended before an answer was given; stopping without writing .env." "6k: EOF on password prompt prints stop message"
  assert_eq "$([[ -e "${EOF_PW_DIR}/.env" ]] && echo exists || echo absent)" "absent" "6k: EOF on password prompt writes no .env"

  rc="$(cat "${WORK_ROOT}/pty-eof_pw2.rc")"; out="$(cat "${WORK_ROOT}/pty-eof_pw2.out")"
  assert_eq "$rc" "2" "6k: EOF on password confirm prompt exits 2 promptly"
  assert_contains "$out" "Input ended before an answer was given; stopping without writing .env." "6k: EOF on password confirm prompt prints stop message"
  assert_eq "$([[ -e "${EOF_PW2_DIR}/.env" ]] && echo exists || echo absent)" "absent" "6k: EOF on password confirm prompt writes no .env"

  rc="$(cat "${WORK_ROOT}/pty-bad3_pw.rc")"; out="$(cat "${WORK_ROOT}/pty-bad3_pw.out")"
  assert_eq "$rc" "2" "6k: 3 invalid password attempts exit 2 promptly"
  assert_contains "$out" "Too many invalid answers; stopping without writing .env." "6k: 3 invalid password attempts print stop message"
  assert_eq "$([[ -e "${BAD3_PW_DIR}/.env" ]] && echo exists || echo absent)" "absent" "6k: 3 invalid password attempts write no .env"

  # 6l. Valid answer after 1 or 2 invalid ones still succeeds (Ollama URL and password;
  #     menu after 2 invalid is covered in 6e, key after 1 empty is covered in 6f).
  rc="$(cat "${WORK_ROOT}/pty-retry_ollama.rc")"; out="$(cat "${WORK_ROOT}/pty-retry_ollama.out")"
  assert_eq "$rc" "0" "6l: valid Ollama URL after 2 invalid ones succeeds"
  assert_eq "$(grep -c '^OLLAMA_URL=http://127.0.0.1:9$' "${RETRY_OLLAMA_DIR}/.env" 2>/dev/null)" "1" "6l: recovered Ollama URL written to .env"

  rc="$(cat "${WORK_ROOT}/pty-retry_pw.rc")"; out="$(cat "${WORK_ROOT}/pty-retry_pw.out")"
  assert_eq "$rc" "0" "6l: valid password after 2 invalid attempts succeeds"
  assert_contains "$(cat "${RETRY_PW_DIR}/.env" 2>/dev/null)" "PLAYER_ONE_SEED_PASSWORD=pw-final" "6l: recovered password written to .env"

  # 6m. EOF inside `if prompt_yes_no` (voice prompt), EOF on step 4's upgrade offer,
  #     and re-running install.sh into a folder left with extracted deploy/ files after a prompt stop.
  rc="$(cat "${WORK_ROOT}/pty-eof_voice.rc")"; out="$(cat "${WORK_ROOT}/pty-eof_voice.out")"
  assert_eq "$rc" "2" "6m: EOF inside if prompt_yes_no (voice prompt) exits 2"
  assert_contains "$out" "Input ended before an answer was given; stopping without writing .env." "6m: EOF on voice prompt prints stop message"
  assert_eq "$([[ -e "${EOF_VOICE_DIR}/.env" ]] && echo exists || echo absent)" "absent" "6m: EOF on voice prompt writes no .env"

  rc="$(cat "${WORK_ROOT}/pty-eof_upgrade.rc")"; out="$(cat "${WORK_ROOT}/pty-eof_upgrade.out")"
  assert_eq "$rc" "2" "6m: EOF on step-4 upgrade prompt exits 2"
  assert_contains "$out" "No answer: stopping. Nothing was changed." "6m: EOF on step-4 upgrade prompt uses upgrade-specific wording"
  assert_contains "$out" "./upgrade.sh v4.2.0" "6m: EOF on step-4 upgrade prompt names the unattended upgrade command"
  assert_not_contains "$out" "stopping without writing .env" "6m: EOF on step-4 upgrade prompt does not say without writing .env"
  assert_eq "$(sha256sum "${API_INST_DIR}/.env" | awk '{print $1}')" "$api_env_sha_before" "6m: EOF on step-4 upgrade prompt leaves .env unchanged"

  # Re-run into EOF_MENU_DIR (which already has extracted deploy/ files from 6h, without .env).
  assert_eq "$([[ -f "${EOF_MENU_DIR}/docker-compose.yml" ]] && echo present || echo absent)" "present" "6m: stopped folder still holds extracted deploy/ files"
  set +e
  out="$(PATH="${ARCONLY_BIN}:$PATH" STUB_DOCKER_STATE="$ARCONLY_STATE" \
    ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    "${DEPLOY_DIR}/install.sh" --non-interactive --skip-smoke --no-voice \
      --version v4.1.0 --tarball-url "file://${TGZ_410}" --dir "$EOF_MENU_DIR" \
      --username bob --password-file "$PW_FILE" "${PROV[@]}" 2>&1)"
  rc=$?
  set -e
  assert_eq "$rc" "0" "6m: re-run into folder left after prompt stop exits 0"
  assert_contains "$(cat "${EOF_MENU_DIR}/.env" 2>/dev/null)" "ARC_VERSION=4.1.0" "6m: re-run writes .env cleanly"
else
  fail "script command not available to test piped TTY install"
fi

# ============================================================================
# 7. Security review regressions (P1-P4, P6-P9)
# ============================================================================

echo "=== 7. Security review regressions (P1-P4, P6-P9) ==="

# 7a. P1: Disk-space guard (10 TB reported by du) aborts BEFORE stopping any container
cp "${BACKUP_DIR}/.env" "${INSTALL_DIR}/.env"
chmod 600 "${INSTALL_DIR}/.env"
: > "${UPG_STATE}/docker.log"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_DU_KB=10737418240 \
  "${INSTALL_DIR}/upgrade.sh" v4.2.0 --backup --backup-dir "${WORK_ROOT}/bkp-diskfull" --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "P1: disk-space guard returns non-zero when volumes exceed free space"
assert_contains "$out" "Insufficient free disk space" "P1: disk-space guard prints clear error"
assert_not_contains "$(cat "${UPG_STATE}/docker.log")" "stop" "P1: disk-space guard aborts before any compose stop"
assert_contains "$(cat "${INSTALL_DIR}/.env")" "ARC_VERSION=4.1.0" "P1: disk-space guard leaves ARC_VERSION untouched"

# 7b. P2: Streamed tar backup archives are user-owned 0600 (no /dst container bind mount)
assert_eq "$(stat -c '%a' "${BACKUP_DIR}/player-one-home.tar.gz")" "600" "P2: player-one-home.tar.gz has mode 600"
assert_eq "$(stat -c '%u' "${BACKUP_DIR}/player-one-home.tar.gz")" "$(id -u)" "P2: player-one-home.tar.gz is owned by host user"

# 7c. P3a: Pre-check catches corrupt tar.gz BEFORE stopping or wiping live stack
BAD_TAR="${WORK_ROOT}/bad-tar-archive"
cp -a "$BACKUP_DIR" "$BAD_TAR"
printf 'not-a-valid-gzip-archive\n' > "${BAD_TAR}/fold-data.tar.gz"
(cd "$BAD_TAR" && sha256sum player-one-home.tar.gz player-one-state.tar.gz fold-data.tar.gz qdrant-data.tar.gz .env docker-compose.yml versions.env manifest.env > SHA256SUMS)
: > "${UPG_STATE}/docker.log"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" "${INSTALL_DIR}/restore.sh" "$BAD_TAR" --yes --skip-smoke 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "P3: restore pre-check refuses corrupt tar archive"
assert_contains "$out" 'archive "fold-data.tar.gz" failed integrity test' "P3: corrupt archive message printed"
assert_not_contains "$(cat "${UPG_STATE}/docker.log")" "stop" "P3: corrupt archive fails before stopping live stack"

# 7d. P3b: Mid-restore extraction failure prints clear recovery guidance via EXIT trap
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" STUB_FAIL_EXTRACT_ARCHIVE="fold-data.tar.gz" \
  "${INSTALL_DIR}/restore.sh" "$BACKUP_DIR" --yes --skip-smoke 2>&1)"
rc=$?
set -e
assert_eq "$rc" "2" "P3: mid-restore extraction failure exits non-zero"
assert_contains "$out" "Restore failed partway through." "P3: EXIT trap prints partial-state warning"
assert_contains "$out" "./restore.sh ${BACKUP_DIR}" "P3: EXIT trap prints safe re-run command"

# 7e. P4a: Crafted manifest with unknown volume name is refused BEFORE any docker call
BAD_VOL="${WORK_ROOT}/bad-manifest-vol"
cp -a "$BACKUP_DIR" "$BAD_VOL"
cp "${BAD_VOL}/player-one-state.tar.gz" "${BAD_VOL}/db.tar.gz"
sed -i 's/^COMPOSE_PROJECT_NAME=.*/COMPOSE_PROJECT_NAME=victim/' "${BAD_VOL}/manifest.env"
sed -i 's/^VOLUMES_INCLUDED=.*/VOLUMES_INCLUDED=player-one-home,player-one-state,fold-data,qdrant-data,db/' "${BAD_VOL}/manifest.env"
(cd "$BAD_VOL" && sha256sum player-one-home.tar.gz player-one-state.tar.gz fold-data.tar.gz qdrant-data.tar.gz db.tar.gz .env docker-compose.yml versions.env manifest.env > SHA256SUMS)
: > "${UPG_STATE}/docker.log"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" "${INSTALL_DIR}/restore.sh" "$BAD_VOL" --yes --skip-smoke 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "P4: restore refuses manifest with unsupported volume name"
assert_contains "$out" 'unsupported volume "db"' "P4: unsupported volume message"
assert_eq "$(cat "${UPG_STATE}/docker.log")" "" "P4: unsupported volume refused before any docker call"

# 7f. P4b: Crafted manifest COMPOSE_PROJECT_NAME=victim and evil BACKUP_HELPER_IMAGE in backup are ignored
CRAFTED_VICTIM="${WORK_ROOT}/crafted-victim-proj"
cp -a "$BACKUP_DIR" "$CRAFTED_VICTIM"
sed -i 's/^COMPOSE_PROJECT_NAME=.*/COMPOSE_PROJECT_NAME=victim/' "${CRAFTED_VICTIM}/manifest.env"
sed -i 's|^BACKUP_HELPER_IMAGE=.*|BACKUP_HELPER_IMAGE=evil.example.com/pwn:latest|' "${CRAFTED_VICTIM}/versions.env"
(cd "$CRAFTED_VICTIM" && sha256sum player-one-home.tar.gz player-one-state.tar.gz fold-data.tar.gz qdrant-data.tar.gz .env docker-compose.yml versions.env manifest.env > SHA256SUMS)
: > "${UPG_STATE}/docker.log"
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" "${INSTALL_DIR}/restore.sh" "$CRAFTED_VICTIM" --yes --skip-smoke 2>&1)"
assert_contains "$out" "Restore complete." "P4: restore ignores backup project name and helper image"
assert_not_contains "$(cat "${UPG_STATE}/docker.log")" "victim_" "P4: restore never targets backup manifest COMPOSE_PROJECT_NAME"
assert_not_contains "$(cat "${UPG_STATE}/docker.log")" "evil.example.com/pwn" "P4: restore never runs backup BACKUP_HELPER_IMAGE"
assert_not_contains "$(cat "${INSTALL_DIR}/versions.env")" "evil.example.com/pwn" "P4: restore never overwrites live versions.env with backup helper image"

# 7f2. P4c: Backup whose .env sets a different COMPOSE_PROJECT_NAME is refused BEFORE any docker call
BAD_ENV_PROJ="${WORK_ROOT}/bad-env-project"
cp -a "$BACKUP_DIR" "$BAD_ENV_PROJ"
printf 'COMPOSE_PROJECT_NAME=victim\n' >> "${BAD_ENV_PROJ}/.env"
(cd "$BAD_ENV_PROJ" && sha256sum player-one-home.tar.gz player-one-state.tar.gz fold-data.tar.gz qdrant-data.tar.gz .env docker-compose.yml versions.env manifest.env > SHA256SUMS)
: > "${UPG_STATE}/docker.log"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" "${INSTALL_DIR}/restore.sh" "$BAD_ENV_PROJ" --yes --skip-smoke 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "P4: restore refuses backup .env with different COMPOSE_PROJECT_NAME"
assert_contains "$out" 'COMPOSE_PROJECT_NAME="victim"' "P4: project mismatch message printed"
assert_eq "$(cat "${UPG_STATE}/docker.log")" "" "P4: project mismatch refused before any docker call"

# 7g. P6: docker-compose.override.yml modifying fold service refuses backup BEFORE stopping containers
cp "${BACKUP_DIR}/.env" "${INSTALL_DIR}/.env"
chmod 600 "${INSTALL_DIR}/.env"
cat > "${INSTALL_DIR}/docker-compose.override.yml" <<'OVR'
services:
  fold:
    volumes:
      - /mnt/custom:/data/attachments
OVR
: > "${UPG_STATE}/docker.log"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${INSTALL_DIR}/upgrade.sh" v4.2.0 --backup --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
rm -f "${INSTALL_DIR}/docker-compose.override.yml"
assert_eq "$rc" "1" "P6: docker-compose.override.yml touching fold refuses backup"
assert_contains "$out" "docker-compose.override.yml modifies the fold or qdrant service" "P6: override refusal message"
assert_not_contains "$(cat "${UPG_STATE}/docker.log")" "stop" "P6: override refusal happens before stopping containers"

# 7h. P8: Failed usermod does NOT claim user was added to docker group
DABS_NOGRP_BIN="${WORK_ROOT}/dabs-nogrp-bin"
DABS_NOGRP_STATE="${WORK_ROOT}/dabs-nogrp-state"
mkdir -p "$DABS_NOGRP_BIN" "$DABS_NOGRP_STATE"
cp "${DABS_BIN}/curl" "${DABS_NOGRP_BIN}/curl"
make_docker_stub "${WORK_ROOT}/tmpl-nogrp" "$DABS_NOGRP_STATE"
cat > "${DABS_NOGRP_BIN}/sudo" <<EOF
#!/usr/bin/env bash
if [[ "\$1" == "sh" && "\$2" == *get-docker.sh ]]; then
  cp "${WORK_ROOT}/tmpl-nogrp/docker" "${DABS_NOGRP_BIN}/docker"
  chmod +x "${DABS_NOGRP_BIN}/docker"
  exit 0
fi
if [[ "\$1" == "usermod" ]]; then
  exit 1
fi
if [[ "\$1" == "docker" ]]; then
  shift
  exec "${DABS_NOGRP_BIN}/docker" "\$@"
fi
exit 0
EOF
chmod +x "${DABS_NOGRP_BIN}/sudo"
if PATH="${DABS_NOGRP_BIN}:${SAFE_SYS_BIN}" command -v docker >/dev/null 2>&1; then
  fail "P8: 7h PATH starts with docker absent"
else
  pass "P8: 7h PATH starts with docker absent"
fi
out="$(PATH="${DABS_NOGRP_BIN}:${SAFE_SYS_BIN}" USER=alice STUB_DOCKER_STATE="$DABS_NOGRP_STATE" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --non-interactive --install-docker --skip-smoke --no-voice "${PROV[@]}" \
    --dir "${WORK_ROOT}/inst-nogrp" --tarball-url "file://${TGZ_410}" --password-file "$PW_FILE" 2>&1)"
assert_eq "$([[ -x "${DABS_NOGRP_BIN}/docker" ]] && echo installed || echo missing)" "installed" "P8: 7h Docker-absent flow ran stub get-docker.sh installer"
assert_contains "$(cat "${DABS_NOGRP_STATE}/docker.log")" "compose pull" "P8: 7h ran stub docker compose pull (not real Docker)"
assert_contains "$(cat "${DABS_NOGRP_STATE}/docker.log")" "compose up -d" "P8: 7h ran stub docker compose up -d (not real Docker)"
assert_not_contains "$out" "You have been added to the docker group" "P8: failed usermod does not claim user was added"
assert_contains "$out" "Could not add your user to the docker group automatically" "P8: failed usermod prints honest fallback"

# 7i. P9a: Hostile version strings refused (via --version AND via mocked API tag_name), including 4.1.0.1
for bad_ver in 'v1.2.3/../x' '1.2.3;id' '1.2.3 x' '4.1.0.1'; do
  set +e
  out="$("${DEPLOY_DIR}/install.sh" --version "$bad_ver" --dry-run 2>&1)"
  rc=$?
  set -e
  assert_eq "$rc" "2" "P9: install.sh --version refuses hostile version (${bad_ver})"

  printf '{"tag_name": "%s"}\n' "$bad_ver" > "${MOCK_WWW}/repos/1p-dev/arc/releases/latest"
  set +e
  out="$(PATH="${ARCONLY_BIN}:$PATH" STUB_DOCKER_STATE="$ARCONLY_STATE" \
    ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    "${DEPLOY_DIR}/install.sh" --non-interactive --dir "${WORK_ROOT}/inst-badapi" \
      --api-base-url "$MOCK_BASE" --release-base-url "$MOCK_BASE" --password-file "$PW_FILE" 2>&1)"
  rc=$?
  set -e
  assert_eq "$rc" "2" "P9: install.sh refuses hostile API tag_name (${bad_ver})"
done
printf '{"tag_name": "v4.1.0"}\n' > "${MOCK_WWW}/repos/1p-dev/arc/releases/latest"

# 7j. P9b: upgrade.sh with no TTY and neither --backup nor --no-backup defaults to taking a backup
cp "${BACKUP_DIR}/.env" "${INSTALL_DIR}/.env"
chmod 600 "${INSTALL_DIR}/.env"
NOTTY_BKP_PARENT="${WORK_ROOT}/bkp-notty-default"
out="$(setsid -w env PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${INSTALL_DIR}/upgrade.sh" v4.2.0 --backup-dir "$NOTTY_BKP_PARENT" --skip-smoke --tarball-url "file://${TGZ_420}" </dev/null 2>&1)"
assert_contains "$out" "Backup complete:" "P9: non-TTY upgrade without flag defaults to taking backup"
assert_contains "$out" "Arc upgraded cleanly: v4.1.0 -> v4.2.0" "P9: non-TTY default-backup upgrade succeeds"
if [[ -n "$(find "$NOTTY_BKP_PARENT" -mindepth 1 -maxdepth 1 -type d 2>/dev/null)" ]]; then
  pass "P9: non-TTY default backup folder created"
else
  fail "P9: non-TTY default backup folder missing"
fi

# ============================================================================
# 8. Image override preservation across upgrade.sh (TRAEFIK_IMAGE, QDRANT_IMAGE,
#    FOLD_VERSION, and PLAYER_ONE_*_IMAGE) + pre-pull uses effective pins
# ============================================================================

echo "=== 8. upgrade.sh image override preservation checks ==="

OVR_STATE="${WORK_ROOT}/ovr-state"
OVR_BIN="${WORK_ROOT}/ovr-bin"
make_docker_stub "$OVR_BIN" "$OVR_STATE"
TGZ_OVR_410="${WORK_ROOT}/v4.1.0-ovr.tar.gz"
TGZ_OVR_420="${WORK_ROOT}/v4.2.0-ovr.tar.gz"
make_release_tarball "4.1.0" "$TGZ_OVR_410" "0.6.4" "traefik:v3.6.20" "qdrant/qdrant:v1.13.5"
make_release_tarball "4.2.0" "$TGZ_OVR_420" "0.6.5" "traefik:v3.6.25" "qdrant/qdrant:v1.13.6"

setup_ovr_install() {
  local dir="$1"
  rm -rf "$dir"
  PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" \
    ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    "${DEPLOY_DIR}/install.sh" --non-interactive --skip-smoke \
      --version v4.1.0 --dir "$dir" --tarball-url "file://${TGZ_OVR_410}" \
      --username "admin" --password-file "$PW_FILE" --url "http://localhost:8080" \
      --with-fold --no-voice "${PROV[@]}" >/dev/null 2>&1
}

# 8a. Explicit overrides (TRAEFIK_IMAGE, QDRANT_IMAGE, FOLD_VERSION, PLAYER_ONE_GATEWAY_IMAGE) survive upgrade
#     and pre-pull receives the overridden pins (never the target release's defaults).
OVR_DIR_A="${WORK_ROOT}/ovr-a"
setup_ovr_install "$OVR_DIR_A"
sed -i 's|^TRAEFIK_IMAGE=.*|TRAEFIK_IMAGE=traefik:v3.6|' "${OVR_DIR_A}/.env"
sed -i 's|^QDRANT_IMAGE=.*|QDRANT_IMAGE=registry.example.com/custom/qdrant:v1.99.0|' "${OVR_DIR_A}/.env"
sed -i 's|^FOLD_VERSION=.*|FOLD_VERSION=0.6.9-custom|' "${OVR_DIR_A}/.env"
printf 'PLAYER_ONE_GATEWAY_IMAGE=registry.example.com/custom/gateway:9.9.9\n' >> "${OVR_DIR_A}/.env"
rm -f "${OVR_STATE}/last-pull.env"
PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_A}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_OVR_420}" >/dev/null 2>&1
assert_eq "$(grep '^TRAEFIK_IMAGE=' "${OVR_DIR_A}/.env")" "TRAEFIK_IMAGE=traefik:v3.6" "8a: explicit TRAEFIK_IMAGE override survives upgrade"
assert_not_contains "$(cat "${OVR_DIR_A}/.env")" "TRAEFIK_IMAGE=traefik:v3.6.25" "8a: TRAEFIK_IMAGE not overwritten by target pin"
assert_eq "$(grep '^QDRANT_IMAGE=' "${OVR_DIR_A}/.env")" "QDRANT_IMAGE=registry.example.com/custom/qdrant:v1.99.0" "8a: explicit QDRANT_IMAGE override survives upgrade"
assert_eq "$(grep '^FOLD_VERSION=' "${OVR_DIR_A}/.env")" "FOLD_VERSION=0.6.9-custom" "8a: explicit FOLD_VERSION override survives upgrade"
assert_eq "$(grep '^PLAYER_ONE_GATEWAY_IMAGE=' "${OVR_DIR_A}/.env")" "PLAYER_ONE_GATEWAY_IMAGE=registry.example.com/custom/gateway:9.9.9" "8a: explicit PLAYER_ONE_GATEWAY_IMAGE override survives upgrade"
assert_eq "$(grep '^ARC_VERSION=' "${OVR_DIR_A}/.env")" "ARC_VERSION=4.2.0" "8a: ARC_VERSION still moves to target"
assert_eq "$(grep '^TRAEFIK_IMAGE=' "${OVR_STATE}/last-pull.env")" "TRAEFIK_IMAGE=traefik:v3.6" "8a: pre-pull env uses overridden TRAEFIK_IMAGE"
assert_not_contains "$(cat "${OVR_STATE}/last-pull.env")" "TRAEFIK_IMAGE=traefik:v3.6.25" "8a: pre-pull env does not pull target TRAEFIK_IMAGE when overridden"
assert_eq "$(grep '^QDRANT_IMAGE=' "${OVR_STATE}/last-pull.env")" "QDRANT_IMAGE=registry.example.com/custom/qdrant:v1.99.0" "8a: pre-pull env uses overridden QDRANT_IMAGE"

# 8b. Values equal to the old release's default (from versions.env) move to the new default
OVR_DIR_B="${WORK_ROOT}/ovr-b"
setup_ovr_install "$OVR_DIR_B"
rm -f "${OVR_STATE}/last-pull.env"
PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_B}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_OVR_420}" >/dev/null 2>&1
assert_contains "$(cat "${OVR_DIR_B}/.env")" "TRAEFIK_IMAGE=traefik:v3.6.25" "8b: default TRAEFIK_IMAGE moves from old default to new default"
assert_contains "$(cat "${OVR_DIR_B}/.env")" "QDRANT_IMAGE=qdrant/qdrant:v1.13.6" "8b: default QDRANT_IMAGE moves from old default to new default"
assert_contains "$(cat "${OVR_DIR_B}/.env")" "FOLD_VERSION=0.6.5" "8b: default FOLD_VERSION moves from old default to new default"
assert_contains "$(cat "${OVR_STATE}/last-pull.env")" "TRAEFIK_IMAGE=traefik:v3.6.25" "8b: pre-pull env pulls new default TRAEFIK_IMAGE"

# 8c. Unset image values in .env get the new release's default
OVR_DIR_C="${WORK_ROOT}/ovr-c"
setup_ovr_install "$OVR_DIR_C"
grep -v -E '^(TRAEFIK_IMAGE|QDRANT_IMAGE|FOLD_VERSION)=' "${OVR_DIR_C}/.env" > "${OVR_DIR_C}/.env.tmp"
mv "${OVR_DIR_C}/.env.tmp" "${OVR_DIR_C}/.env"
chmod 600 "${OVR_DIR_C}/.env"
rm -f "${OVR_STATE}/last-pull.env"
PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_C}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_OVR_420}" >/dev/null 2>&1
assert_contains "$(cat "${OVR_DIR_C}/.env")" "TRAEFIK_IMAGE=traefik:v3.6.25" "8c: unset TRAEFIK_IMAGE gets new default"
assert_contains "$(cat "${OVR_DIR_C}/.env")" "QDRANT_IMAGE=qdrant/qdrant:v1.13.6" "8c: unset QDRANT_IMAGE gets new default"
assert_contains "$(cat "${OVR_DIR_C}/.env")" "FOLD_VERSION=0.6.5" "8c: unset FOLD_VERSION gets new default"
assert_contains "$(cat "${OVR_STATE}/last-pull.env")" "TRAEFIK_IMAGE=traefik:v3.6.25" "8c: pre-pull env gets new default TRAEFIK_IMAGE when unset"

# 8d. Missing versions.env falls back to docker-compose.yml default: override survives, compose default moves
OVR_DIR_D="${WORK_ROOT}/ovr-d"
setup_ovr_install "$OVR_DIR_D"
rm -f "${OVR_DIR_D}/versions.env"
sed -i 's|^TRAEFIK_IMAGE=.*|TRAEFIK_IMAGE=traefik:v3.6-pinned|' "${OVR_DIR_D}/.env"
PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_D}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_OVR_420}" >/dev/null 2>&1
assert_contains "$(cat "${OVR_DIR_D}/.env")" "TRAEFIK_IMAGE=traefik:v3.6-pinned" "8d: explicit TRAEFIK_IMAGE survives even when versions.env is absent"

# 8d2. Missing versions.env with values equal to compose defaults moves to target defaults
TGZ_OVR_430="${WORK_ROOT}/v4.3.0-ovr.tar.gz"
make_release_tarball "4.3.0" "$TGZ_OVR_430" "0.6.6" "traefik:v3.6.30" "qdrant/qdrant:v1.13.9"
OVR_DIR_D2="${WORK_ROOT}/ovr-d2"
setup_ovr_install "$OVR_DIR_D2"
rm -f "${OVR_DIR_D2}/versions.env"
# Match deploy/docker-compose.yml defaults exactly
sed -i 's|^TRAEFIK_IMAGE=.*|TRAEFIK_IMAGE=traefik:v3.6.25|' "${OVR_DIR_D2}/.env"
sed -i 's|^QDRANT_IMAGE=.*|QDRANT_IMAGE=qdrant/qdrant:v1.13.6|' "${OVR_DIR_D2}/.env"
sed -i 's|^FOLD_VERSION=.*|FOLD_VERSION=0.6.4|' "${OVR_DIR_D2}/.env"
rm -f "${OVR_STATE}/last-pull.env"
PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_D2}/upgrade.sh" v4.3.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_OVR_430}" >/dev/null 2>&1
assert_contains "$(cat "${OVR_DIR_D2}/.env")" "TRAEFIK_IMAGE=traefik:v3.6.30" "8d2: no versions.env + compose-default TRAEFIK_IMAGE moves to target"
assert_contains "$(cat "${OVR_DIR_D2}/.env")" "QDRANT_IMAGE=qdrant/qdrant:v1.13.9" "8d2: no versions.env + compose-default QDRANT_IMAGE moves to target"
assert_contains "$(cat "${OVR_DIR_D2}/.env")" "FOLD_VERSION=0.6.6" "8d2: no versions.env + compose-default FOLD_VERSION moves to target"
assert_contains "$(cat "${OVR_STATE}/last-pull.env")" "TRAEFIK_IMAGE=traefik:v3.6.30" "8d2: pre-pull env uses moved TRAEFIK_IMAGE"

# 8e. P2-1: An appended override survives (last line wins, matching compose-go);
#     when the effective (last) line equals the old default, ALL lines for that key rewrite.
OVR_DIR_E="${WORK_ROOT}/ovr-e"
setup_ovr_install "$OVR_DIR_E"
printf 'TRAEFIK_IMAGE=traefik:v3.6\n' >> "${OVR_DIR_E}/.env"
rm -f "${OVR_STATE}/last-pull.env"
PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_E}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_OVR_420}" >/dev/null 2>&1
assert_eq "$(grep '^TRAEFIK_IMAGE=' "${OVR_DIR_E}/.env" | tail -n 1)" "TRAEFIK_IMAGE=traefik:v3.6" "8e: appended TRAEFIK_IMAGE override survives upgrade"
assert_eq "$(grep -c '^TRAEFIK_IMAGE=' "${OVR_DIR_E}/.env")" "2" "8e: appended override leaves existing lines untouched"
assert_not_contains "$(cat "${OVR_DIR_E}/.env")" "TRAEFIK_IMAGE=traefik:v3.6.25" "8e: appended override is not overwritten by target pin"
assert_not_contains "$(cat "${OVR_STATE}/last-pull.env")" "TRAEFIK_IMAGE=traefik:v3.6.25" "8e: pre-pull keeps appended override"

OVR_DIR_E2="${WORK_ROOT}/ovr-e2"
setup_ovr_install "$OVR_DIR_E2"
sed -i 's|^TRAEFIK_IMAGE=.*|TRAEFIK_IMAGE=traefik:v3.6-old-temp|' "${OVR_DIR_E2}/.env"
printf 'TRAEFIK_IMAGE=traefik:v3.6.20\n' >> "${OVR_DIR_E2}/.env"
PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_E2}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_OVR_420}" >/dev/null 2>&1
assert_not_contains "$(cat "${OVR_DIR_E2}/.env")" "TRAEFIK_IMAGE=traefik:v3.6-old-temp" "8e2: when effective last line equals old default, earlier lines rewrite too"
assert_not_contains "$(cat "${OVR_DIR_E2}/.env")" "TRAEFIK_IMAGE=traefik:v3.6.20" "8e2: when effective last line equals old default, last line rewrites too"
assert_eq "$(grep -c '^TRAEFIK_IMAGE=traefik:v3.6.25$' "${OVR_DIR_E2}/.env")" "2" "8e2: all lines for the key rewritten to new default"

# 8f. P2-1: An `export KEY=` override survives with no new line appended;
#     an `export KEY=` equal to the old default rewrites cleanly with no duplicate.
OVR_DIR_F="${WORK_ROOT}/ovr-f"
setup_ovr_install "$OVR_DIR_F"
sed -i 's|^TRAEFIK_IMAGE=.*|export TRAEFIK_IMAGE=traefik:v3.6|' "${OVR_DIR_F}/.env"
sed -i 's|^QDRANT_IMAGE=.*|  export   QDRANT_IMAGE=registry.example.com/custom/qdrant:v1.99.0|' "${OVR_DIR_F}/.env"
rm -f "${OVR_STATE}/last-pull.env"
PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_F}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_OVR_420}" >/dev/null 2>&1
assert_contains "$(cat "${OVR_DIR_F}/.env")" "export TRAEFIK_IMAGE=traefik:v3.6" "8f: export TRAEFIK_IMAGE override survives upgrade"
assert_eq "$(grep -cE '^[[:space:]]*(export[[:space:]]+)?TRAEFIK_IMAGE=' "${OVR_DIR_F}/.env")" "1" "8f: no duplicate TRAEFIK_IMAGE line appended"
assert_not_contains "$(cat "${OVR_DIR_F}/.env")" "traefik:v3.6.25" "8f: export TRAEFIK_IMAGE not overwritten by target pin"
assert_contains "$(cat "${OVR_DIR_F}/.env")" "  export   QDRANT_IMAGE=registry.example.com/custom/qdrant:v1.99.0" "8f: spaced export QDRANT_IMAGE override survives upgrade"
assert_eq "$(grep -cE '^[[:space:]]*(export[[:space:]]+)?QDRANT_IMAGE=' "${OVR_DIR_F}/.env")" "1" "8f: no duplicate QDRANT_IMAGE line appended"

OVR_DIR_F2="${WORK_ROOT}/ovr-f2"
setup_ovr_install "$OVR_DIR_F2"
sed -i 's|^TRAEFIK_IMAGE=.*|export TRAEFIK_IMAGE=traefik:v3.6.20|' "${OVR_DIR_F2}/.env"
PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_F2}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_OVR_420}" >/dev/null 2>&1
assert_contains "$(cat "${OVR_DIR_F2}/.env")" "TRAEFIK_IMAGE=traefik:v3.6.25" "8f2: export TRAEFIK_IMAGE equal to old default moves to new default"
assert_eq "$(grep -cE '^[[:space:]]*(export[[:space:]]+)?TRAEFIK_IMAGE=' "${OVR_DIR_F2}/.env")" "1" "8f2: export default rewritten in place with no duplicate"

# 8g. Inline comments stripped on unquoted values when reading (as compose-go does)
OVR_DIR_G="${WORK_ROOT}/ovr-g"
setup_ovr_install "$OVR_DIR_G"
sed -i 's|^TRAEFIK_IMAGE=.*|TRAEFIK_IMAGE=traefik:v3.6.20 # default pin|' "${OVR_DIR_G}/.env"
sed -i 's|^QDRANT_IMAGE=.*|QDRANT_IMAGE=registry.example.com/qdrant:v1.99.0 # custom override|' "${OVR_DIR_G}/.env"
PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_G}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_OVR_420}" >/dev/null 2>&1
assert_contains "$(cat "${OVR_DIR_G}/.env")" "TRAEFIK_IMAGE=traefik:v3.6.25" "8g: unquoted default with inline comment classifies as default and moves"
assert_contains "$(cat "${OVR_DIR_G}/.env")" "QDRANT_IMAGE=registry.example.com/qdrant:v1.99.0 # custom override" "8g: unquoted override with inline comment survives untouched"

# 8g2. Quoted defaults and overrides, with and without inline comments, across upgrade.sh,
#      install.sh, restore.sh, and smoke-check.sh (compose-compatible parsing).
OVR_DIR_G2="${WORK_ROOT}/ovr-g2"
setup_ovr_install "$OVR_DIR_G2"
sed -i 's|^TRAEFIK_IMAGE=.*|TRAEFIK_IMAGE="traefik:v3.6.20" # note|' "${OVR_DIR_G2}/.env"
sed -i "s|^QDRANT_IMAGE=.*|QDRANT_IMAGE='qdrant/qdrant:v1.13.5' # single-quoted default|" "${OVR_DIR_G2}/.env"
sed -i 's|^FOLD_VERSION=.*|FOLD_VERSION="0.6.4"|' "${OVR_DIR_G2}/.env"
PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_G2}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_OVR_420}" >/dev/null 2>&1
assert_contains "$(cat "${OVR_DIR_G2}/.env")" "TRAEFIK_IMAGE=traefik:v3.6.25" "8g2: double-quoted default with inline comment moves to new default"
assert_contains "$(cat "${OVR_DIR_G2}/.env")" "QDRANT_IMAGE=qdrant/qdrant:v1.13.6" "8g2: single-quoted default with inline comment moves to new default"
assert_contains "$(cat "${OVR_DIR_G2}/.env")" "FOLD_VERSION=0.6.5" "8g2: double-quoted default without comment moves to new default"

OVR_DIR_G3="${WORK_ROOT}/ovr-g3"
setup_ovr_install "$OVR_DIR_G3"
sed -i 's|^TRAEFIK_IMAGE=.*|TRAEFIK_IMAGE="traefik:v3.6-custom" # keep me|' "${OVR_DIR_G3}/.env"
sed -i "s|^QDRANT_IMAGE=.*|QDRANT_IMAGE='registry.example.com/qdrant:v1.99.0' # keep me|" "${OVR_DIR_G3}/.env"
PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_G3}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_OVR_420}" >/dev/null 2>&1
assert_contains "$(cat "${OVR_DIR_G3}/.env")" 'TRAEFIK_IMAGE="traefik:v3.6-custom" # keep me' "8g2: double-quoted override with inline comment survives untouched"
assert_contains "$(cat "${OVR_DIR_G3}/.env")" "QDRANT_IMAGE='registry.example.com/qdrant:v1.99.0' # keep me" "8g2: single-quoted override with inline comment survives untouched"

# Direct reader matrix across install.sh, upgrade.sh, restore.sh, and smoke-check.sh
ENV_PARSE_FIXTURE="${WORK_ROOT}/env-parse-fixture.env"
cat > "$ENV_PARSE_FIXTURE" <<'ENVFIX'
UNQUOTED=plain-val
UNQUOTED_COMMENT=plain-val # inline comment
UNQUOTED_HASH=abc#def # comment after hash
DQ_PLAIN="dq-val"
DQ_COMMENT="dq-val" # trailing "comment"
DQ_INNER_HASH="dq # kept" # trailing comment
DQ_ESCAPED="a\"b\$c\\d" # escaped quotes
SQ_PLAIN='sq-val'
SQ_COMMENT='sq-val' # trailing 'comment'
SQ_INNER_HASH='sq # kept' # trailing comment
HTTP_PORT="9191" # custom port
ENVFIX
for script_name in install.sh upgrade.sh restore.sh; do
  parse_script="${DEPLOY_DIR}/${script_name}"
  for pair in \
    "UNQUOTED|plain-val" \
    "UNQUOTED_COMMENT|plain-val" \
    "UNQUOTED_HASH|abc#def" \
    "DQ_PLAIN|dq-val" \
    "DQ_COMMENT|dq-val" \
    "DQ_INNER_HASH|dq # kept" \
    "DQ_ESCAPED|a\"b\$c\\d" \
    "SQ_PLAIN|sq-val" \
    "SQ_COMMENT|sq-val" \
    "SQ_INNER_HASH|sq # kept" \
    "HTTP_PORT|9191"; do
    k="${pair%%|*}"
    want="${pair#*|}"
    got="$(bash -c 'source <(sed -e "s/^main \"\$@\"\$//" "$1"); read_env_value "$2" "$3"' _ "$parse_script" "$ENV_PARSE_FIXTURE" "$k")"
    assert_eq "$got" "$want" "8g2: ${script_name} read_env_value ${k}"
  done
done
# smoke-check.sh parses quoted HTTP_PORT with inline comment
SMK_PARSE_DIR="${WORK_ROOT}/smk-parse-dir"
mkdir -p "$SMK_PARSE_DIR"
cp "${DEPLOY_DIR}/smoke-check.sh" "$SMK_PARSE_DIR/"
printf 'HTTP_PORT="9292" # custom port\n' > "${SMK_PARSE_DIR}/.env"
SMK_PARSE_BIN="${WORK_ROOT}/smk-parse-bin"
mkdir -p "$SMK_PARSE_BIN"
cat > "${SMK_PARSE_BIN}/curl" <<'STUBC'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${SMK_PARSE_CURL_LOG:?}"
exit 7
STUBC
chmod +x "${SMK_PARSE_BIN}/curl"
: > "${WORK_ROOT}/smk-parse-curl.log"
set +e
# A BASE_URL in the caller's environment would replace the port under test.
env -u BASE_URL PATH="${SMK_PARSE_BIN}:$PATH" SMK_PARSE_CURL_LOG="${WORK_ROOT}/smk-parse-curl.log" SMOKE_TIMEOUT_S=0 SMOKE_UI_TIMEOUT_S=0 SMOKE_CHECK_DOCKER=0 \
  "${SMK_PARSE_DIR}/smoke-check.sh" >/dev/null 2>&1
set -e
assert_contains "$(cat "${WORK_ROOT}/smk-parse-curl.log")" "http://localhost:9292/health" "8g2: smoke-check.sh parses quoted HTTP_PORT with inline comment"

# 8h. Pre-pull honours docker-compose.override.yml when present
OVR_DIR_H="${WORK_ROOT}/ovr-h"
setup_ovr_install "$OVR_DIR_H"
cat > "${OVR_DIR_H}/docker-compose.override.yml" <<'OVR'
services:
  gateway:
    labels:
      - "example.custom=true"
OVR
: > "${OVR_STATE}/docker.log"
PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_H}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_OVR_420}" >/dev/null 2>&1
assert_contains "$(grep 'pull' "${OVR_STATE}/docker.log")" "-f ${OVR_DIR_H}/docker-compose.override.yml" "8h: pre-pull passes -f docker-compose.override.yml when present"

# 8h2. restore.sh pre-pull honours install_dir's docker-compose.override.yml (matching upgrade.sh),
#      leaves it untouched, ignores any override in $PWD or backup_dir, and keeps stop/up without -f.
OVR_RESTORE_DIR="${WORK_ROOT}/ovr-restore-h2"
OVR_RESTORE_STATE="${WORK_ROOT}/ovr-restore-h2-state"
mkdir -p "$OVR_RESTORE_DIR" "${OVR_RESTORE_STATE}/volumes"
cp "${DEPLOY_DIR}/docker-compose.yml" "${DEPLOY_DIR}/restore.sh" "${OVR_RESTORE_DIR}/"
cp "${BACKUP_DIR}/.env" "${OVR_RESTORE_DIR}/.env"
chmod 600 "${OVR_RESTORE_DIR}/.env"
cat > "${OVR_RESTORE_DIR}/docker-compose.override.yml" <<'OVR'
services:
  gateway:
    pull_policy: never
OVR
ovr_restore_sha_before="$(sha256sum "${OVR_RESTORE_DIR}/docker-compose.override.yml" | awk '{print $1}')"

# Dry-run from another working directory mentions the install dir's override file
out="$(cd "$WORK_ROOT" && PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_RESTORE_STATE" \
  "${OVR_RESTORE_DIR}/restore.sh" "$BACKUP_DIR" --dry-run --yes --dir "$OVR_RESTORE_DIR" 2>&1)"
assert_contains "$out" "${OVR_RESTORE_DIR}/docker-compose.override.yml" "8h2: restore.sh --dry-run notes install dir docker-compose.override.yml"

# Real restore from another working directory passes -f <install_dir>/docker-compose.override.yml on pre-pull
: > "${OVR_RESTORE_STATE}/docker.log"
out="$(cd "$WORK_ROOT" && PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_RESTORE_STATE" \
  "${OVR_RESTORE_DIR}/restore.sh" "$BACKUP_DIR" --yes --skip-smoke --dir "$OVR_RESTORE_DIR" 2>&1)"
assert_contains "$out" "Restore complete." "8h2: restore.sh succeeds with docker-compose.override.yml present"
restore_pull_line="$(grep '^compose .* pull$' "${OVR_RESTORE_STATE}/docker.log" | head -n 1 || true)"
assert_contains "$restore_pull_line" "-f ${BACKUP_DIR}/docker-compose.yml -f ${OVR_RESTORE_DIR}/docker-compose.override.yml --env-file ${BACKUP_DIR}/.env pull" \
  "8h2: restore.sh pre-pull passes -f docker-compose.override.yml from install_dir"
restore_up_line="$(grep '^compose up -d$' "${OVR_RESTORE_STATE}/docker.log" | head -n 1 || true)"
assert_eq "$restore_up_line" "compose up -d" "8h2: restore.sh up -d runs without -f so Compose auto-discovers override in install_dir"
restore_stop_line="$(grep '^compose --profile fold --profile voice-bot stop$' "${OVR_RESTORE_STATE}/docker.log" | head -n 1 || true)"
assert_eq "$restore_stop_line" "compose --profile fold --profile voice-bot stop" "8h2: restore.sh stop runs without -f so Compose auto-discovers override in install_dir"
ovr_restore_sha_after="$(sha256sum "${OVR_RESTORE_DIR}/docker-compose.override.yml" | awk '{print $1}')"
assert_eq "$ovr_restore_sha_after" "$ovr_restore_sha_before" "8h2: restore.sh leaves install_dir docker-compose.override.yml byte-identical"

# When install_dir has no override file, neither $PWD's override nor an untrusted backup override is used or copied
OVR_RESTORE_NO_OVR="${WORK_ROOT}/ovr-restore-h2-none"
BKP_UNTRUSTED_OVR="${WORK_ROOT}/bkp-untrusted-ovr-h2"
mkdir -p "$OVR_RESTORE_NO_OVR"
cp "${DEPLOY_DIR}/docker-compose.yml" "${DEPLOY_DIR}/restore.sh" "${OVR_RESTORE_NO_OVR}/"
cp "${BACKUP_DIR}/.env" "${OVR_RESTORE_NO_OVR}/.env"
chmod 600 "${OVR_RESTORE_NO_OVR}/.env"
cp -a "$BACKUP_DIR" "$BKP_UNTRUSTED_OVR"
cat > "${BKP_UNTRUSTED_OVR}/docker-compose.override.yml" <<'OVR'
services:
  gateway:
    image: evil.example.com/override:latest
OVR
: > "${OVR_RESTORE_STATE}/docker.log"
out="$(cd "$OVR_RESTORE_DIR" && PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_RESTORE_STATE" \
  "${OVR_RESTORE_NO_OVR}/restore.sh" "$BKP_UNTRUSTED_OVR" --yes --skip-smoke --dir "$OVR_RESTORE_NO_OVR" 2>&1)"
assert_contains "$out" "Restore complete." "8h2: restore.sh succeeds without override in install_dir"
restore_pull_no_ovr="$(grep '^compose .* pull$' "${OVR_RESTORE_STATE}/docker.log" | head -n 1 || true)"
assert_eq "$restore_pull_no_ovr" "compose -f ${BKP_UNTRUSTED_OVR}/docker-compose.yml --env-file ${BKP_UNTRUSTED_OVR}/.env pull" \
  "8h2: restore.sh omits override -f when install_dir has none (ignores PWD and backup_dir overrides)"
assert_eq "$([[ -e "${OVR_RESTORE_NO_OVR}/docker-compose.override.yml" ]] && echo exists || echo absent)" "absent" \
  "8h2: restore.sh never copies backup_dir docker-compose.override.yml into install_dir"

# 8i. P2-2: Forced write failure in apply step leaves .env byte-identical, removes .env.new.*,
#     keeps .env.pre-upgrade.* (0600), and prints the restore hint and .env.pre-upgrade path.
OVR_DIR_I="${WORK_ROOT}/ovr-i"
setup_ovr_install "$OVR_DIR_I"
for v in arc_player-one-home arc_player-one-state arc_fold-data arc_qdrant-data; do
  mkdir -p "${OVR_STATE}/volumes/${v}"
  printf 'fixture-%s\n' "$v" > "${OVR_STATE}/volumes/${v}/data.txt"
done
env_sha_before="$(sha256sum "${OVR_DIR_I}/.env" | awk '{print $1}')"
FAIL_CP_BIN="${WORK_ROOT}/fail-cp-bin"
mkdir -p "$FAIL_CP_BIN"
REAL_CP="$(command -v cp)"
cat > "${FAIL_CP_BIN}/cp" <<EOF
#!/usr/bin/env bash
last_arg="\${@: -1}"
if [[ "\$last_arg" == "${OVR_DIR_I}/.env" || "\$last_arg" == "${OVR_DIR_I}/.env.new."* ]]; then
  printf 'PART' > "\$last_arg" 2>/dev/null || true
  echo "cp: error writing '\$last_arg': No space left on device" >&2
  exit 1
fi
exec "${REAL_CP}" "\$@"
EOF
chmod +x "${FAIL_CP_BIN}/cp"
FAIL_BKP_PARENT="${WORK_ROOT}/bkp-apply-fail"
set +e
out="$(PATH="${FAIL_CP_BIN}:${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_I}/upgrade.sh" v4.2.0 --backup --backup-dir "$FAIL_BKP_PARENT" --skip-smoke --tarball-url "file://${TGZ_OVR_420}" 2>&1)"
rc=$?
set -e
env_sha_after="$(sha256sum "${OVR_DIR_I}/.env" | awk '{print $1}')"
assert_eq "$rc" "1" "8i: forced apply write failure exits 1"
assert_eq "$env_sha_after" "$env_sha_before" "8i: forced apply write failure leaves .env byte-identical"
assert_contains "$out" "./restore.sh" "8i: forced apply write failure prints restore hint"
assert_contains "$out" ".env.pre-upgrade." "8i: forced apply write failure prints .env.pre-upgrade path"
pre_upg_file="$(find "$OVR_DIR_I" -maxdepth 1 -name '.env.pre-upgrade.*' | head -n 1)"
if [[ -n "$pre_upg_file" ]]; then
  assert_eq "$(stat -c '%a' "$pre_upg_file")" "600" "8i: .env.pre-upgrade.* has mode 600"
else
  fail "8i: .env.pre-upgrade.* file was not created"
fi
leftover_tmp="$(find "$OVR_DIR_I" -maxdepth 1 -name '.env.new.*' | head -n 1)"
assert_eq "$leftover_tmp" "" "8i: failed apply cleans up temporary .env.new.* file"

# 8j. P2-2: Forced tar extraction failure in apply step also leaves .env byte-identical and prints restore hint
OVR_DIR_J="${WORK_ROOT}/ovr-j"
setup_ovr_install "$OVR_DIR_J"
env_sha_j_before="$(sha256sum "${OVR_DIR_J}/.env" | awk '{print $1}')"
FAIL_TAR_BIN="${WORK_ROOT}/fail-tar-bin"
mkdir -p "$FAIL_TAR_BIN"
REAL_TAR="$(command -v tar)"
cat > "${FAIL_TAR_BIN}/tar" <<EOF
#!/usr/bin/env bash
if [[ "\$PWD" == "${OVR_DIR_J}" && "\${1:-}" == "-xf" && "\${2:-}" == "-" ]]; then
  echo "tar: write error: No space left on device" >&2
  exit 2
fi
exec "${REAL_TAR}" "\$@"
EOF
chmod +x "${FAIL_TAR_BIN}/tar"
FAIL_TAR_BKP="${WORK_ROOT}/bkp-tar-fail"
set +e
out="$(PATH="${FAIL_TAR_BIN}:${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_J}/upgrade.sh" v4.2.0 --backup --backup-dir "$FAIL_TAR_BKP" --skip-smoke --tarball-url "file://${TGZ_OVR_420}" 2>&1)"
rc=$?
set -e
env_sha_j_after="$(sha256sum "${OVR_DIR_J}/.env" | awk '{print $1}')"
assert_eq "$rc" "1" "8j: forced tar apply failure exits 1"
assert_eq "$env_sha_j_after" "$env_sha_j_before" "8j: forced tar apply failure leaves .env byte-identical"
assert_contains "$out" "./restore.sh" "8j: forced tar apply failure prints restore hint"
assert_contains "$out" ".env.pre-upgrade." "8j: forced tar apply failure prints .env.pre-upgrade path"

# 8k. Clear-text .env.pre-upgrade.* cleanup on success, 0600 creation on failure,
#     set_env_value mktemp inside TMP_WORK_DIR (not loose in /tmp), and restore.sh .env.pre-restore.* 0600.
# shellcheck disable=SC2016  # literal source text checks
assert_not_contains "$(cat "${DEPLOY_DIR}/upgrade.sh")" 'cp -p "$env_file" "$pre_upgrade_candidate"' "8k: upgrade.sh never uses cp -p for .env.pre-upgrade"
# shellcheck disable=SC2016
assert_contains "$(cat "${DEPLOY_DIR}/upgrade.sh")" 'install -m 600 "$env_file" "$pre_upgrade_candidate"' "8k: upgrade.sh creates .env.pre-upgrade with install -m 600"
# shellcheck disable=SC2016
assert_contains "$(cat "${DEPLOY_DIR}/restore.sh")" 'install -m 600 "${install_dir}/.env" "$prev_env_copy"' "8k: restore.sh creates .env.pre-restore with install -m 600"

# Passing upgrade with smoke-check removes .env.pre-upgrade.*
TGZ_OVR_420_PASS="${WORK_ROOT}/v4.2.0-ovr-pass.tar.gz"
PASS_STAGE="${WORK_ROOT}/pkg-ovr-pass"
mkdir -p "${PASS_STAGE}/arc-4.2.0/deploy"
cp "${DEPLOY_DIR}/docker-compose.yml" "${DEPLOY_DIR}/install.sh" "${DEPLOY_DIR}/upgrade.sh" "${DEPLOY_DIR}/restore.sh" "${PASS_STAGE}/arc-4.2.0/deploy/"
printf '#!/usr/bin/env bash\nexit 0\n' > "${PASS_STAGE}/arc-4.2.0/deploy/smoke-check.sh"
chmod +x "${PASS_STAGE}/arc-4.2.0/deploy/smoke-check.sh"
printf 'ARC_VERSION=4.2.0\nFOLD_VERSION=0.6.5\nQDRANT_IMAGE=qdrant/qdrant:v1.13.6\nTRAEFIK_IMAGE=traefik:v3.6.25\nBACKUP_HELPER_IMAGE=alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab\n' > "${PASS_STAGE}/arc-4.2.0/deploy/versions.env"
tar -czf "$TGZ_OVR_420_PASS" -C "$PASS_STAGE" "arc-4.2.0"

OVR_DIR_K="${WORK_ROOT}/ovr-k-pass"
setup_ovr_install "$OVR_DIR_K"
MKTEMP_LOG_BIN="${WORK_ROOT}/mktemp-log-bin"
mkdir -p "$MKTEMP_LOG_BIN"
REAL_MKTEMP="$(command -v mktemp)"
cat > "${MKTEMP_LOG_BIN}/mktemp" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "${WORK_ROOT}/mktemp-calls.log"
exec "${REAL_MKTEMP}" "\$@"
EOF
chmod +x "${MKTEMP_LOG_BIN}/mktemp"
: > "${WORK_ROOT}/mktemp-calls.log"
PATH="${MKTEMP_LOG_BIN}:${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_K}/upgrade.sh" v4.2.0 --no-backup --tarball-url "file://${TGZ_OVR_420_PASS}" >/dev/null 2>&1
assert_eq "$(find "$OVR_DIR_K" -maxdepth 1 -name '.env.pre-upgrade.*' | wc -l | tr -d ' ')" "0" "8k: passing upgrade removes .env.pre-upgrade.* after smoke check"
# Every non-directory mktemp call in upgrade.sh must pass a template inside its own work dir (no bare mktemp in /tmp)
bare_mktemp_calls="$(grep -c '^$' "${WORK_ROOT}/mktemp-calls.log" || true)"
assert_eq "$bare_mktemp_calls" "0" "8k: set_env_value never calls bare mktemp in /tmp"
assert_contains "$(cat "${WORK_ROOT}/mktemp-calls.log")" "/.env-set.XXXXXX" "8k: set_env_value creates temp file inside TMP_WORK_DIR"

# Failing smoke-check keeps .env.pre-upgrade.* (mode 600 even if source .env was 0644) and reports its path
OVR_DIR_K2="${WORK_ROOT}/ovr-k-fail"
setup_ovr_install "$OVR_DIR_K2"
chmod 644 "${OVR_DIR_K2}/.env"
set +e
out="$(PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_K2}/upgrade.sh" v4.2.0 --no-backup --tarball-url "file://${TGZ_420_FAIL}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "8k: failing smoke-check exits 1"
assert_contains "$out" "Your previous .env was saved at: ${OVR_DIR_K2}/.env.pre-upgrade." "8k: failing smoke-check reports .env.pre-upgrade path"
k2_pre_upg="$(find "$OVR_DIR_K2" -maxdepth 1 -name '.env.pre-upgrade.*' | head -n 1)"
if [[ -n "$k2_pre_upg" ]]; then
  assert_eq "$(stat -c '%a' "$k2_pre_upg")" "600" "8k: .env.pre-upgrade.* created mode 600 even when source .env was 0644"
else
  fail "8k: .env.pre-upgrade.* was not kept on smoke-check failure"
fi

# --skip-smoke keeps .env.pre-upgrade.* (mode 600) and reports its path since no check passed
OVR_DIR_K3="${WORK_ROOT}/ovr-k-skip-smoke"
setup_ovr_install "$OVR_DIR_K3"
out="$(PATH="${OVR_BIN}:$PATH" STUB_DOCKER_STATE="$OVR_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${OVR_DIR_K3}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_OVR_420_PASS}" 2>&1)"
assert_contains "$out" "Arc upgraded cleanly: v4.1.0 -> v4.2.0" "8k: --skip-smoke upgrade succeeds"
assert_contains "$out" "Your previous .env was saved at: ${OVR_DIR_K3}/.env.pre-upgrade." "8k: --skip-smoke reports .env.pre-upgrade path"
k3_pre_upg="$(find "$OVR_DIR_K3" -maxdepth 1 -name '.env.pre-upgrade.*' | head -n 1)"
if [[ -n "$k3_pre_upg" ]]; then
  assert_eq "$(stat -c '%a' "$k3_pre_upg")" "600" "8k: --skip-smoke keeps .env.pre-upgrade.* with mode 600"
else
  fail "8k: --skip-smoke did not keep .env.pre-upgrade.*"
fi

# restore.sh keeps .env.pre-restore.* and creates it mode 600 even when live .env was 0644
RESTORE_PERM_DIR="${WORK_ROOT}/restore-perm-dir"
mkdir -p "$RESTORE_PERM_DIR"
cp "${DEPLOY_DIR}/docker-compose.yml" "${DEPLOY_DIR}/restore.sh" "${RESTORE_PERM_DIR}/"
cp "${BACKUP_DIR}/.env" "${RESTORE_PERM_DIR}/.env"
chmod 644 "${RESTORE_PERM_DIR}/.env"
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" \
  "${RESTORE_PERM_DIR}/restore.sh" "$BACKUP_DIR" --yes --skip-smoke 2>&1)"
assert_contains "$out" "A copy of your previous .env was kept at: ${RESTORE_PERM_DIR}/.env.pre-restore." "8k: restore.sh keeps and reports .env.pre-restore.*"
rest_pre_file="$(find "$RESTORE_PERM_DIR" -maxdepth 1 -name '.env.pre-restore.*' | head -n 1)"
if [[ -n "$rest_pre_file" ]]; then
  assert_eq "$(stat -c '%a' "$rest_pre_file")" "600" "8k: restore.sh creates .env.pre-restore.* mode 600 even when live .env was 0644"
else
  fail "8k: restore.sh did not keep .env.pre-restore.*"
fi

# restore.sh writes through a symlinked .env (preserving the symlink and chmod 600 on its target)
RESTORE_SYMLINK_DIR="${WORK_ROOT}/restore-symlink-dir"
RESTORE_SYMLINK_TARGET="${WORK_ROOT}/restore-symlink-target.env"
mkdir -p "$RESTORE_SYMLINK_DIR"
cp "${DEPLOY_DIR}/docker-compose.yml" "${DEPLOY_DIR}/restore.sh" "${RESTORE_SYMLINK_DIR}/"
sed 's/^ARC_VERSION=.*/ARC_VERSION=4.2.0/' "${BACKUP_DIR}/.env" > "$RESTORE_SYMLINK_TARGET"
chmod 644 "$RESTORE_SYMLINK_TARGET"
ln -s "$RESTORE_SYMLINK_TARGET" "${RESTORE_SYMLINK_DIR}/.env"
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" \
  "${RESTORE_SYMLINK_DIR}/restore.sh" "$BACKUP_DIR" --yes --skip-smoke 2>&1)"
assert_contains "$out" "Restore complete. Arc v4.1.0 is running at:" "8k: restore.sh succeeds with symlinked .env"
assert_eq "$([[ -L "${RESTORE_SYMLINK_DIR}/.env" ]] && echo symlink || echo plain)" "symlink" "8k: restore.sh preserves symlinked .env instead of replacing it with a plain file"
assert_eq "$(readlink "${RESTORE_SYMLINK_DIR}/.env")" "$RESTORE_SYMLINK_TARGET" "8k: restore.sh keeps original symlink target"
assert_contains "$(cat "$RESTORE_SYMLINK_TARGET")" "ARC_VERSION=4.1.0" "8k: restore.sh writes restored .env through symlink to target"
assert_eq "$(stat -c '%a' "$RESTORE_SYMLINK_TARGET")" "600" "8k: restore.sh sets mode 600 on symlink target"

# ============================================================================
# 9. Fold is part of Arc and needs one embedding provider: compose wiring, the fold
#    entrypoint, start.sh's token, installer and upgrade flags, smoke check
# ============================================================================

echo "=== 9. Fold always on, embedding provider required ==="

COMPOSE_FILE="${DEPLOY_DIR}/docker-compose.yml"
service_block() {
  awk -v svc="  $1:" '$0 == svc {on=1; print; next} on && /^  [a-z]/{exit} on{print}' "$COMPOSE_FILE"
}
fold_block="$(service_block fold)"
qdrant_block="$(service_block qdrant)"
gateway_block="$(service_block gateway)"
for var in GOOGLE_API_KEY OPENROUTER_API_KEY OLLAMA_URL INDEXING_CONCURRENCY CHUNK_SUMMARY_CONCURRENCY LLM_REQUEST_TIMEOUT_SECS; do
  assert_not_contains "$fold_block" "      ${var}: \${" "9a: fold service takes ${var} from .env via env_file, not shell interpolation"
done
for var in INDEXING_CONCURRENCY CHUNK_SUMMARY_CONCURRENCY LLM_REQUEST_TIMEOUT_SECS; do
  assert_not_contains "$(awk '/^write_env_file\(\) \{$/{on=1} on{print} on && /^\}$/{exit}' "${DEPLOY_DIR}/install.sh")" "$var" "9a: install.sh does not write ${var}"
done
assert_contains "$fold_block" '      OPENAI_API_KEY: ""' "9a: fold service clears OPENAI_API_KEY from env_file (Fold would also turn it on as an LLM)"
assert_contains "$fold_block" '"host.docker.internal:host-gateway"' "9a: fold service maps host.docker.internal to the Docker host"
assert_not_contains "$fold_block" "      EMBEDDING_DIMENSION:" "9a: fold service leaves EMBEDDING_DIMENSION to Fold"
assert_not_contains "$fold_block" "profiles:" "9a: fold has no profile, so a plain docker compose up -d starts it"
assert_not_contains "$qdrant_block" "profiles:" "9a: qdrant has no profile"
assert_contains "$gateway_block" "      - path: .env" "9a: the gateway loads .env via env_file"
# shellcheck disable=SC2016  # literal start.sh text
assert_contains "$(cat "${DEPLOY_DIR}/start.sh")" 'export FOLD_URL="${FOLD_URL:-http://fold:3030}"' "9a: the gateway reaches Fold by default, with no .env line"
assert_contains "$gateway_block" "- fold-secret:/run/fold-secret " "9a: the gateway mounts fold-secret read-write to make the token" # secret-scan-ok: fake test value or name only
assert_contains "$fold_block" "- fold-secret:/run/fold-secret:ro " "9a: fold mounts fold-secret read-only" # secret-scan-ok: fake test value or name only
assert_eq "$(grep -c 'fold-secret:/run/fold-secret' "$COMPOSE_FILE")" "2" "9a: nothing else mounts fold-secret" # secret-scan-ok: fake test value or name only
assert_contains "$(awk '/^volumes:/{on=1} on' "$COMPOSE_FILE")" "  fold-secret:" "9a: fold-secret is a named volume"

# Fold reads LLM_PROVIDER_<LABEL>_<FIELD> and takes the label up to the next
# underscore, so a two-word label (PLAYER_ONE) becomes "player", has no TYPE,
# and is skipped without a word: Fold then has no LLM and pauses every job.
llm_keys="$(grep -oE '^ +LLM_PROVIDER_[A-Za-z0-9_]+:' <<< "$fold_block" | tr -d ' :' || true)"
assert_eq "$([[ -n "$llm_keys" ]] && echo yes || echo no)" "yes" "9a: fold service sets an LLM provider"
llm_bad="$(grep -vE '^LLM_PROVIDER_[A-Z0-9]+_(TYPE|BASE_URL|MODEL|API_KEY|PRIORITY|EXTRA_HEADERS)$' <<< "$llm_keys" || true)"
assert_eq "$llm_bad" "" "9a: every LLM_PROVIDER_ key has a one-word label Fold can parse"
while IFS= read -r llm_label; do
  assert_contains "$llm_keys" "LLM_PROVIDER_${llm_label}_TYPE" "9a: LLM provider label ${llm_label} has the TYPE Fold requires"
done < <(sed -E 's/^LLM_PROVIDER_([A-Z0-9]+)_.*/\1/' <<< "$llm_keys" | sort -u)

# Run the fold entrypoint's own shell line, with the Fold binary swapped for `env`,
# the token file moved to a test path, and a valid /player-one/workspaces root.
FOLD_SECRET_TEST_DIR="${WORK_ROOT}/fold-secret-test"
mkdir -p "$FOLD_SECRET_TEST_DIR" "${WORK_ROOT}/guard-ok/player-one/workspaces"
# shellcheck disable=SC2016
entry_line="$(grep -F -- "- 'refuse_wide_mount()" <<< "$fold_block" | head -n 1)"
entry_line="${entry_line#*- \'}"
entry_line="${entry_line%%\' #*}"
entry_line="${entry_line%\'}"
entry_line="${entry_line//\$\$/\$}"
entry_line="${entry_line//\'\'/\'}" # YAML's escaped single quote, as compose reads it
entry_line="${entry_line//\/run\/fold-secret\/token/${FOLD_SECRET_TEST_DIR}/token}"
entry_line="${entry_line//\/player-one/${WORK_ROOT}/guard-ok/player-one}"
entry_line="${entry_line/find \/data/true}"
entry_line="${entry_line//sleep infinity &/sleep 30 \&}"
entry_line="${entry_line/exec setpriv --reuid=1000 --regid=1000 --clear-groups --no-new-privs \/app\/fold/exec env}"
if [[ "$entry_line" == *"exec env" && "$entry_line" == *"sleep 30 &"* && "$entry_line" == *"${FOLD_SECRET_TEST_DIR}/token"* && "$entry_line" == *"; true "* ]]; then
  pass "9b: fold entrypoint line found and made runnable"
else
  fail "9b: fold entrypoint line not found or changed shape: ${entry_line}"
fi
run_entry() { env -i PATH="$PATH" "$@" sh -c "$entry_line" 2>&1; }

entry_env="$(run_entry ADMIN_BOOTSTRAP_TOKEN=t GOOGLE_API_KEY= OPENROUTER_API_KEY= OLLAMA_URL=http://ollama.test:11434)" # secret-scan-ok: fake test value
for var in GOOGLE_API_KEY OPENROUTER_API_KEY; do
  assert_not_contains "$entry_env" "${var}=" "9b: fold entrypoint unsets empty ${var}"
done
assert_contains "$entry_env" "OLLAMA_URL=http://ollama.test:11434" "9b: fold entrypoint keeps a set OLLAMA_URL"
entry_env="$(run_entry ADMIN_BOOTSTRAP_TOKEN=t GOOGLE_API_KEY=gk-set OLLAMA_URL=)" # secret-scan-ok: fake test value
assert_contains "$entry_env" "GOOGLE_API_KEY=gk-set" "9b: fold entrypoint keeps a set GOOGLE_API_KEY" # secret-scan-ok: fake test value
assert_not_contains "$entry_env" "OLLAMA_URL=" "9b: fold entrypoint unsets empty OLLAMA_URL"
# shellcheck disable=SC2016  # fake test value is literal
entry_env="$(run_entry ADMIN_BOOTSTRAP_TOKEN=t GOOGLE_API_KEY=-z OPENROUTER_API_KEY='a b #$x "q" '"'"'s' OLLAMA_URL=-n)" # secret-scan-ok: fake test value
assert_contains "$entry_env" "GOOGLE_API_KEY=-z" "9b: fold entrypoint keeps a key that looks like a test flag" # secret-scan-ok: fake test value
assert_contains "$entry_env" "OPENROUTER_API_KEY=a b #\$x \"q\" 's" "9b: fold entrypoint keeps a key with spaces, #, \$ and quotes" # secret-scan-ok: fake test value
assert_contains "$entry_env" "OLLAMA_URL=-n" "9b: fold entrypoint keeps OLLAMA_URL=-n"

# No provider: held (no placeholder vectors), with one plain line, never a crash loop.
# The hold must end at once with exit 0 on TERM: as PID 1 a bare `sleep` ignores TERM,
# is killed with 137 after 10 s, and upgrade.sh's backup then refuses an unclean stop.
# held_entry <env...>: prints "held=<0|1> rc=<code> secs=<n>" after sending TERM.
HOLD_OUT="${WORK_ROOT}/hold.out"
held_entry() {
  env -i PATH="$PATH" "$@" sh -c "$entry_line" > "$HOLD_OUT" 2>&1 &
  local pid=$! held=0 start rc
  sleep 1
  kill -0 "$pid" 2>/dev/null && held=1
  start=$SECONDS
  kill -TERM "$pid" 2>/dev/null
  wait "$pid"
  rc=$?
  printf 'held=%s rc=%s secs=%s' "$held" "$rc" "$((SECONDS - start))"
}
hold_result="$(held_entry ADMIN_BOOTSTRAP_TOKEN=t GOOGLE_API_KEY= OPENROUTER_API_KEY= OLLAMA_URL=)" # secret-scan-ok: fake test value or name only
entry_env="$(cat "$HOLD_OUT")"
assert_contains "$hold_result" "held=1" "9b: fold entrypoint holds Fold when it has no embedding provider"
assert_contains "$hold_result" "rc=0" "9b: a held Fold stops with exit 0 on TERM (docker compose stop, upgrade backups)"
assert_eq "$(( ${hold_result##*secs=} <= 1 ))" "1" "9b: a held Fold stops at once on TERM (not after a 10 s kill)"
assert_not_contains "$entry_env" "PATH=" "9b: a held Fold never starts Fold"
assert_contains "$entry_env" "Fold is waiting for an embedding provider, so memory search in Arc is off. Put your key in .env as GOOGLE_API_KEY (a free key: https://aistudio.google.com/apikey), or set OPENROUTER_API_KEY or OLLAMA_URL instead, then run: docker compose up -d" "9b: the hold says what to do in one plain line"
assert_not_contains "$entry_env" "=<" "9b: the hold line has no NAME=<value> shape for a redactor to eat"
hold_result="$(held_entry ADMIN_BOOTSTRAP_TOKEN=t OPENAI_API_KEY=sk-only)" # secret-scan-ok: fake test value
assert_contains "$hold_result" "held=1" "9b: an OpenAI key alone is not an embedding provider here"

# The token: .env's FOLD_TOKEN wins; else the gateway's file; else a plain stop.
printf 'fold_file1234_fromthevolume' > "${FOLD_SECRET_TEST_DIR}/token" # secret-scan-ok: fake test value
entry_env="$(run_entry ADMIN_BOOTSTRAP_TOKEN= ADMIN_API_KEY= OLLAMA_URL=http://ollama.test:11434)" # secret-scan-ok: fake test value or name only
assert_contains "$entry_env" "ADMIN_BOOTSTRAP_TOKEN=fold_file1234_fromthevolume" "9b: without FOLD_TOKEN, Fold reads the token the gateway made" # secret-scan-ok: fake test value
assert_contains "$entry_env" "ADMIN_API_KEY=fold_file1234_fromthevolume" "9b: the file token is also Fold's admin key" # secret-scan-ok: fake test value
entry_env="$(run_entry ADMIN_BOOTSTRAP_TOKEN=fold_envtoken_fromdotenv ADMIN_API_KEY=fold_envtoken_fromdotenv OLLAMA_URL=http://ollama.test:11434)" # secret-scan-ok: fake test value
assert_contains "$entry_env" "ADMIN_BOOTSTRAP_TOKEN=fold_envtoken_fromdotenv" "9b: a FOLD_TOKEN from .env wins over the file" # secret-scan-ok: fake test value
assert_not_contains "$entry_env" "fromthevolume" "9b: the file token is not used when .env has one"
rm -f "${FOLD_SECRET_TEST_DIR}/token"
set +e
entry_env="$(run_entry OLLAMA_URL=http://ollama.test:11434)"
rc=$?
set -e
assert_eq "$rc" "1" "9b: no token anywhere stops Fold"
assert_contains "$entry_env" "FATAL: Fold has no admin token" "9b: no token says so"

# start.sh's ensure_fold_token: made once on the volume, mode 600, the gateway's FOLD_TOKEN.
fold_token_fn="$(awk '/^ensure_fold_token\(\) \{$/{on=1} on{print} on && /^\}$/{exit}' "${DEPLOY_DIR}/start.sh")"
if [[ "$fold_token_fn" == *"ensure_fold_token() {"* ]]; then
  pass "9m: start.sh ensure_fold_token found"
else
  fail "9m: start.sh ensure_fold_token not found"
fi
TOKEN_VOL="${WORK_ROOT}/token-vol"
mkdir -p "$TOKEN_VOL"
# shellcheck disable=SC2016  # expanded by the inner sh
run_token_fn() {
  env -i PATH="$PATH" PLAYER_ONE_FOLD_SECRET_DIR="$TOKEN_VOL" "$@" \
    sh -c 'log() { echo "LOG $*"; }; '"$fold_token_fn"'; ensure_fold_token; printf "FOLD_TOKEN=%s\n" "${FOLD_TOKEN:-}"' 2>&1
}
out="$(run_token_fn)"
first_token="$(cat "${TOKEN_VOL}/token" 2>/dev/null || true)"
if [[ "$first_token" =~ ^fold_[0-9a-f]{8}_[0-9a-f]{32}$ ]]; then
  pass "9m: start.sh makes a token in Fold's fold_<8>_<secret> form"
else
  fail "9m: start.sh token has the wrong form: ${first_token}"
fi
assert_eq "$(stat -c '%a' "${TOKEN_VOL}/token" 2>/dev/null)" "600" "9m: the token file is mode 600"
assert_contains "$out" "FOLD_TOKEN=${first_token}" "9m: the gateway gets the token as FOLD_TOKEN"
assert_eq "$(find "$TOKEN_VOL" -name 'token.tmp' | wc -l | tr -d ' ')" "0" "9m: no temp file is left behind"
out="$(run_token_fn)"
assert_eq "$(cat "${TOKEN_VOL}/token")" "$first_token" "9m: a later start keeps the same token"
assert_contains "$out" "FOLD_TOKEN=${first_token}" "9m: a later start reads the same token"
rm -f "${TOKEN_VOL}/token"
rm -f "${TOKEN_VOL}/token"
out="$(run_token_fn FOLD_TOKEN=fold_dotenv12_set)" # secret-scan-ok: fake test value
assert_contains "$out" "FOLD_TOKEN=fold_dotenv12_set" "9m: a FOLD_TOKEN from .env wins" # secret-scan-ok: fake test value
assert_eq "$([[ -e "${TOKEN_VOL}/token" ]] && echo yes || echo no)" "no" "9m: no token file is made when .env has one"
# shellcheck disable=SC2016  # expanded by the inner sh
out="$(env -i PATH="$PATH" PLAYER_ONE_FOLD_SECRET_DIR="${WORK_ROOT}/no-such-volume" \
  sh -c 'log() { echo "LOG $*"; }; '"$fold_token_fn"'; ensure_fold_token; printf "FOLD_TOKEN=%s\n" "${FOLD_TOKEN:-}"' 2>&1)"
assert_contains "$out" "FOLD_TOKEN=" "9m: without the volume (hosted) nothing is made"
assert_eq "$([[ -e "${WORK_ROOT}/no-such-volume" ]] && echo yes || echo no)" "no" "9m: without the volume no folder is created"

# Installer: real installs against the stub docker, from the v4.1.0 tarball.
EMB_BIN="${WORK_ROOT}/emb-bin"
EMB_STATE="${WORK_ROOT}/emb-state"
make_docker_stub "$EMB_BIN" "$EMB_STATE"
EMB_KEY="AIzaEmbeddingTestKey-$$-do-not-print"
EMB_KEY_FILE="${WORK_ROOT}/gemini.key"
printf '%s\n' "$EMB_KEY" > "$EMB_KEY_FILE"
OR_KEY="sk-or-v1-EmbeddingTestKey-$$-do-not-print" # secret-scan-ok: fake test value or name only
OR_KEY_FILE="${WORK_ROOT}/openrouter.key"
printf '%s\n' "$OR_KEY" > "$OR_KEY_FILE"

emb_install() {
  local dir="$1"
  shift
  PATH="${EMB_BIN}:$PATH" STUB_DOCKER_STATE="$EMB_STATE" \
    ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    "${DEPLOY_DIR}/install.sh" --non-interactive --skip-smoke --dir "$dir" \
    --tarball-url "file://${TGZ_410}" --password-file "$PW_FILE" --no-voice "$@" 2>&1
}

# Gemini key from a file: written to .env (mode 600), never echoed. The old flag name still works.
set +e
out="$(emb_install "${WORK_ROOT}/emb-gemini" --fold-gemini-key-file "$EMB_KEY_FILE")"
rc=$?
set -e
assert_eq "$rc" "0" "9c: install with --fold-gemini-key-file exits 0"
assert_eq "$(stat -c '%a' "${WORK_ROOT}/emb-gemini/.env" 2>/dev/null)" "600" "9c: .env holding the Gemini key is mode 600"
assert_eq "$(grep -c "^GOOGLE_API_KEY=${EMB_KEY}\$" "${WORK_ROOT}/emb-gemini/.env" 2>/dev/null)" "1" "9c: Gemini key written to .env as GOOGLE_API_KEY" # secret-scan-ok: fake test value
assert_not_contains "$(cat "${WORK_ROOT}/emb-gemini/.env" 2>/dev/null)" "OLLAMA_URL=" "9c: Gemini choice writes no OLLAMA_URL"
assert_not_contains "$(cat "${WORK_ROOT}/emb-gemini/.env" 2>/dev/null)" "OPENROUTER_API_KEY=" "9c: Gemini choice writes no OpenRouter key"
assert_not_contains "$out" "$EMB_KEY" "9c: installer output never shows the Gemini key"
set +e
out="$(emb_install "${WORK_ROOT}/emb-gemini-old-flag" --fold-embedding-key-file "$EMB_KEY_FILE")"
rc=$?
set -e
assert_eq "$rc" "0" "9c: the old --fold-embedding-key-file flag still gives a Gemini key"
assert_eq "$(grep -c "^GOOGLE_API_KEY=${EMB_KEY}\$" "${WORK_ROOT}/emb-gemini-old-flag/.env" 2>/dev/null)" "1" "9c: the old flag writes GOOGLE_API_KEY" # secret-scan-ok: fake test value

# OpenRouter key from a file: the only provider written.
set +e
out="$(emb_install "${WORK_ROOT}/emb-openrouter" --fold-openrouter-key-file "$OR_KEY_FILE")"
rc=$?
set -e
assert_eq "$rc" "0" "9c: install with --fold-openrouter-key-file exits 0"
assert_eq "$(grep -c "^OPENROUTER_API_KEY=${OR_KEY}\$" "${WORK_ROOT}/emb-openrouter/.env" 2>/dev/null)" "1" "9c: OpenRouter key written to .env" # secret-scan-ok: fake test value
assert_not_contains "$(cat "${WORK_ROOT}/emb-openrouter/.env" 2>/dev/null)" "GOOGLE_API_KEY=" "9c: OpenRouter choice writes no Gemini key"
assert_not_contains "$out" "$OR_KEY" "9c: installer output never shows the OpenRouter key"
assert_contains "$out" "it uses OpenRouter for embeddings." "9c: summary names OpenRouter"

# No provider, unattended: stops before anything is changed, naming the flags.
: > "${EMB_STATE}/docker.log"
set +e
out="$(emb_install "${WORK_ROOT}/emb-none")"
rc=$?
set -e
assert_eq "$rc" "2" "9d: unattended install without a provider stops"
assert_contains "$out" "Error: Arc's memory search needs an embedding provider. Re-run with one of:" "9d: the stop says a provider is needed"
assert_contains "$out" "--fold-gemini-key-file <path>      a Google Gemini API key (free: https://aistudio.google.com/apikey)" "9d: the stop names the Gemini flag and link"
assert_contains "$out" "--fold-openrouter-key-file <path>  an OpenRouter API key" "9d: the stop names the OpenRouter flag"
assert_contains "$out" "--fold-ollama-url <url>            your own Ollama, e.g. http://host.docker.internal:11434" "9d: the stop names the Ollama flag"
assert_contains "$out" "Nothing was changed." "9d: the stop says nothing changed"
assert_eq "$([[ -e "${WORK_ROOT}/emb-none" ]] && echo yes || echo no)" "no" "9d: no install folder is made"
assert_eq "$(wc -c < "${EMB_STATE}/docker.log" | tr -d ' ')" "0" "9d: docker is not called"

# Fold can't be left out.
set +e
out="$(emb_install "${WORK_ROOT}/emb-nofold" --no-fold --fold-gemini-key-file "$EMB_KEY_FILE")"
rc=$?
set -e
assert_eq "$rc" "2" "9e: --no-fold is refused"
assert_contains "$out" "Error: Fold memory search is part of Arc and can't be left out." "9e: --no-fold refusal says why"
assert_eq "$([[ -e "${WORK_ROOT}/emb-nofold" ]] && echo yes || echo no)" "no" "9e: --no-fold makes no install folder"

# Ollama URL: written to .env; an Ollama that does not answer is a warning, not a failure.
set +e
out="$(emb_install "${WORK_ROOT}/emb-ollama" --fold-ollama-url "http://127.0.0.1:9/")"
rc=$?
set -e
assert_eq "$rc" "0" "9f: install with an unreachable Ollama still exits 0"
assert_eq "$(grep -c '^OLLAMA_URL=http://127.0.0.1:9$' "${WORK_ROOT}/emb-ollama/.env" 2>/dev/null)" "1" "9f: Ollama URL written to .env without trailing slash"
assert_contains "$out" "Warning: Ollama did not answer at http://127.0.0.1:9" "9f: unreachable Ollama prints a warning"

# Flag errors.
for pair in "--fold-ollama-url http://127.0.0.1:9 --fold-gemini-key-file ${EMB_KEY_FILE}" \
  "--fold-gemini-key-file ${EMB_KEY_FILE} --fold-openrouter-key-file ${OR_KEY_FILE}" \
  "--fold-embedding-key-file ${EMB_KEY_FILE} --fold-gemini-key-file ${EMB_KEY_FILE}"; do
  set +e
  # shellcheck disable=SC2086  # the pair is split into flags on purpose
  out="$(emb_install "${WORK_ROOT}/emb-both" $pair)"
  rc=$?
  set -e
  assert_eq "$rc" "2" "9g: two provider flags are refused (${pair%% *} with another)"
  assert_contains "$out" "Choose one embedding provider for Fold" "9g: two-provider refusal says choose one"
done
set +e
out="$(emb_install "${WORK_ROOT}/emb-badurl" --fold-ollama-url 'http://x;touch /tmp/pwned')"
rc=$?
set -e
assert_eq "$rc" "2" "9g: malformed Ollama URL is refused"
: > "${WORK_ROOT}/empty.key"
set +e
out="$(emb_install "${WORK_ROOT}/emb-emptykey" --fold-gemini-key-file "${WORK_ROOT}/empty.key")"
rc=$?
set -e
assert_eq "$rc" "2" "9g: empty key file is refused"
assert_eq "$([[ -e "${WORK_ROOT}/emb-emptykey" ]] && echo yes || echo no)" "no" "9g: empty key file is refused before an install folder is made"

# Key file edge cases: surrounding spaces and tabs are dropped, a path with spaces and a
# symlink work, and a whitespace-only file or a directory is refused before any .env.
EMB_KEY_DIR="${WORK_ROOT}/key dir"
mkdir -p "$EMB_KEY_DIR"
printf ' \t%s \t\r\n' "$EMB_KEY" > "${EMB_KEY_DIR}/gemini key.txt"
ln -s "${EMB_KEY_DIR}/gemini key.txt" "${WORK_ROOT}/gemini-key-link"
set +e
out="$(emb_install "${WORK_ROOT}/emb-padded" --fold-gemini-key-file "${WORK_ROOT}/gemini-key-link")"
rc=$?
set -e
assert_eq "$rc" "0" "9j: key file behind a symlink, in a path with spaces, is read"
assert_eq "$(grep -c "^GOOGLE_API_KEY=${EMB_KEY}\$" "${WORK_ROOT}/emb-padded/.env" 2>/dev/null)" "1" "9j: spaces and tabs around the key are dropped" # secret-scan-ok: fake test value
assert_eq "$(find "${WORK_ROOT}/emb-padded" -maxdepth 1 -name '.env.tmp.*' | wc -l | tr -d ' ')" "0" "9j: no .env temp file left behind"
printf ' \t \n' > "${WORK_ROOT}/blank.key"
set +e
out="$(emb_install "${WORK_ROOT}/emb-blankkey" --fold-openrouter-key-file "${WORK_ROOT}/blank.key")"
rc=$?
set -e
assert_eq "$rc" "2" "9j: whitespace-only key file is refused"
assert_eq "$([[ -e "${WORK_ROOT}/emb-blankkey/.env" ]] && echo yes || echo no)" "no" "9j: whitespace-only key file writes no .env"
set +e
out="$(emb_install "${WORK_ROOT}/emb-dirkey" --fold-gemini-key-file "$EMB_KEY_DIR")"
rc=$?
set -e
assert_eq "$rc" "2" "9j: a directory as key file is refused"
assert_contains "$out" "Cannot read Fold embedding key file" "9j: directory refusal says so plainly"

# A key holding shell and .env metacharacters is written quoted, and nothing runs.
# shellcheck disable=SC2016  # literal hostile key
printf 'k$(id>%s/pwned-key)`id`"x\n' "$WORK_ROOT" > "${WORK_ROOT}/hostile.key"
set +e
out="$(emb_install "${WORK_ROOT}/emb-hostile" --fold-openrouter-key-file "${WORK_ROOT}/hostile.key")"
rc=$?
set -e
assert_eq "$rc" "0" "9n: a key with shell metacharacters installs"
assert_eq "$([[ -e "${WORK_ROOT}/pwned-key" ]] && echo yes || echo no)" "no" "9n: nothing in the key runs"
# shellcheck disable=SC2016  # literal expected .env line
assert_contains "$(cat "${WORK_ROOT}/emb-hostile/.env")" "OPENROUTER_API_KEY=\"k\\\$(id>${WORK_ROOT}/pwned-key)\`id\`\\\"x\"" "9n: the key is written double-quoted with \$ and \" escaped" # secret-scan-ok: fake test value

# Running the installer under `bash -x` must not trace the key.
out="$(ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  bash -x "${DEPLOY_DIR}/install.sh" --dry-run --os linux --version v4.1.0 --install-docker --non-interactive \
  --dir "${WORK_ROOT}/emb-xtrace" --fold-gemini-key-file "$EMB_KEY_FILE" 2>&1)"
assert_contains "$out" "GOOGLE_API_KEY=<set, not shown>" "9k: bash -x dry run still reads the key file"
assert_not_contains "$out" "$EMB_KEY" "9k: bash -x never traces the key"

# Dry run: says a key will be written, never its value; host.docker.internal is checked as localhost.
out="$(ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os linux --version v4.1.0 --install-docker --non-interactive --dir "${WORK_ROOT}/emb-dry" \
  --fold-openrouter-key-file "$OR_KEY_FILE" 2>&1)"
assert_contains "$out" "OPENROUTER_API_KEY=<set, not shown>" "9h: dry-run says the OpenRouter key will be written"
assert_not_contains "$out" "$OR_KEY" "9h: dry-run never prints the key"
assert_not_contains "$out" "COMPOSE_PROFILES=fold" "9h: dry-run sets no fold profile"
out="$(ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os linux --version v4.1.0 --install-docker --non-interactive --dir "${WORK_ROOT}/emb-dry2" \
  --fold-ollama-url http://host.docker.internal:11434 2>&1)"
assert_contains "$out" "OLLAMA_URL=http://host.docker.internal:11434" "9h: dry-run shows the Ollama URL"
assert_contains "$out" "curl -fsS --max-time 5 http://127.0.0.1:11434/api/tags" "9h: dry-run checks a host Ollama from the host as 127.0.0.1"
set +e
out="$(ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os linux --version v4.1.0 --install-docker --non-interactive --dir "${WORK_ROOT}/emb-dry3" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "2" "9h: a dry run without a provider stops too"
assert_contains "$out" "Arc's memory search needs an embedding provider" "9h: dry-run stop names the missing provider"

# upgrade.sh and the provider: flags write it; a switch is refused; RAM and disk come first.
upg_emb() {
  local dir="$1"
  shift
  PATH="${EMB_BIN}:$PATH" STUB_DOCKER_STATE="$EMB_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
    "${dir}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_420}" "$@" 2>&1
}
UPE_DIR="${WORK_ROOT}/emb-upgrade"
emb_install "$UPE_DIR" --fold-gemini-key-file "$EMB_KEY_FILE" >/dev/null
upe_env_before="$(sha256sum "${UPE_DIR}/.env" | awk '{print $1}')"
set +e
out="$(upg_emb "$UPE_DIR" --fold-ollama-url http://host.docker.internal:11434)"
rc=$?
set -e
assert_eq "$rc" "2" "9o: upgrade refuses to switch Fold to another provider"
assert_contains "$out" "this Arc's Fold already uses Google Gemini for embeddings. Moving to another provider needs its index rebuilt" "9o: the switch refusal says why"
assert_eq "$(sha256sum "${UPE_DIR}/.env" | awk '{print $1}')" "$upe_env_before" "9o: a refused switch leaves .env untouched"
: > "${EMB_STATE}/docker.log"
set +e
out="$(ARC_INSTALL_MEM_MIB_OVERRIDE=4096 upg_emb "$UPE_DIR")"
rc=$?
set -e
assert_eq "$rc" "1" "9p: upgrade stops on low RAM, like install"
assert_contains "$out" "Memory check failed: found 4 GB RAM; Arc requires at least 8 GB." "9p: low-RAM message"
assert_contains "$out" "No upgrade changes were applied." "9p: low-RAM stop says nothing changed"
assert_not_contains "$(cat "${EMB_STATE}/docker.log")" "pull" "9p: low RAM stops before the pull"
set +e
out="$(ARC_INSTALL_DISK_GIB_OVERRIDE=5 upg_emb "$UPE_DIR")"
rc=$?
set -e
assert_eq "$rc" "1" "9p: upgrade stops on low disk, like install"
assert_contains "$out" "Disk space check failed: found 5 GB free in ${UPE_DIR}; Arc requires at least 15 GB." "9p: low-disk message"
assert_eq "$(sha256sum "${UPE_DIR}/.env" | awk '{print $1}')" "$upe_env_before" "9p: a preflight stop leaves .env untouched"
set +e
out="$(ARC_INSTALL_DISK_GIB_OVERRIDE=0 upg_emb "$UPE_DIR")"
rc=$?
set -e
assert_eq "$rc" "1" "9p: under 1 GiB free still stops the upgrade"
assert_contains "$out" "Disk space check failed: found 0 GB free" "9p: under 1 GiB free is named"
out="$(ARC_INSTALL_MEM_MIB_OVERRIDE=4096 upg_emb "$UPE_DIR" --force-preflight)"
assert_contains "$out" "Arc upgraded cleanly: v4.1.0 -> v4.2.0" "9p: --force-preflight goes on past low RAM"
# A new key for the same provider is written (key rotation), and never shown.
printf 'AIzaRotatedKey-%s\n' "$$" > "${WORK_ROOT}/rotated.key" # secret-scan-ok: fake test value
out="$(PATH="${EMB_BIN}:$PATH" STUB_DOCKER_STATE="$EMB_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  bash -x "${UPE_DIR}/upgrade.sh" v4.2.0 --force --no-backup --skip-smoke --tarball-url "file://${TGZ_420}" \
  --fold-gemini-key-file "${WORK_ROOT}/rotated.key" 2>&1 <<< "" || true)"
assert_eq "$(grep -c "^GOOGLE_API_KEY=AIzaRotatedKey-$$\$" "${UPE_DIR}/.env")" "1" "9o: upgrade writes a new key for the same provider" # secret-scan-ok: fake test value
assert_not_contains "$out" "AIzaRotatedKey" "9o: upgrade under bash -x never shows the key"
# An upgrade flag for a provider clears the other two.
printf 'OPENROUTER_API_KEY=\nOLLAMA_URL=\n' >> "${UPE_DIR}/.env" # secret-scan-ok: fake test value or name only
sed -i '/^GOOGLE_API_KEY=/d' "${UPE_DIR}/.env"
out="$(PATH="${EMB_BIN}:$PATH" STUB_DOCKER_STATE="$EMB_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${UPE_DIR}/upgrade.sh" v4.2.0 --force --no-backup --skip-smoke --tarball-url "file://${TGZ_420}" \
  --fold-openrouter-key-file "$OR_KEY_FILE" 2>&1)"
assert_eq "$(grep -c "^OPENROUTER_API_KEY=${OR_KEY}\$" "${UPE_DIR}/.env")" "1" "9o: upgrade writes an OpenRouter key from a file" # secret-scan-ok: fake test value
assert_eq "$(grep -c '^OLLAMA_URL=$' "${UPE_DIR}/.env")" "1" "9o: the other providers stay empty"
assert_not_contains "$out" "$OR_KEY" "9o: upgrade output never shows the key"

# smoke-check.sh: no embedding provider is a FAIL; Fold not running is a FAIL.
SMK_DIR="${WORK_ROOT}/smoke"
SMK_BIN="${WORK_ROOT}/smoke-bin"
mkdir -p "$SMK_DIR" "$SMK_BIN"
cp "${DEPLOY_DIR}/smoke-check.sh" "${DEPLOY_DIR}/docker-compose.yml" "$SMK_DIR/"
cat > "${SMK_BIN}/curl" <<'CURLSTUB'
#!/usr/bin/env bash
# Stub curl for smoke-check.sh: a healthy Arc on http://arc.test.
out_file="" hdr_file="" fmt="" url=""
while (( $# > 0 )); do
  case "$1" in
    -o) out_file="$2"; shift 2 ;;
    -D) hdr_file="$2"; shift 2 ;;
    -w) fmt="$2"; shift 2 ;;
    --max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
ui_send_headers=1
case "$url" in
  *127.0.0.1:8081*) exit 7 ;;
  */health) body='{"ok":true}'; code=200 ;;
  */)
    ui_attempt=1
    if [[ -n "${STUB_UI_COUNT_FILE:-}" ]]; then
      ui_attempt=$(( $(cat "$STUB_UI_COUNT_FILE" 2>/dev/null || echo 0) + 1 ))
      printf '%s\n' "$ui_attempt" > "$STUB_UI_COUNT_FILE"
    fi
    if (( ${STUB_UI_FAILS:-0} > 0 && ui_attempt <= ${STUB_UI_FAILS:-0} )); then
      body='404 page not found'
      code="${STUB_UI_FAIL_CODE:-404}"
      ui_send_headers=0
    elif (( ${STUB_UI_MISSING_HEADERS_FAILS:-0} > 0 && ui_attempt <= ${STUB_UI_MISSING_HEADERS_FAILS:-0} )); then
      body='<div id="root"></div>'
      code=200
      ui_send_headers=0
    else
      body='<div id="root"></div>'
      code=200
    fi
    ;;
  *) body='{}'; code=401 ;;
esac
if [[ -n "$hdr_file" ]]; then
  if (( ui_send_headers == 1 )); then
    printf 'Content-Security-Policy: default-src self\r\nX-Content-Type-Options: nosniff\r\n' > "$hdr_file"
  else
    printf 'HTTP/1.1 %s Error\r\n' "$code" > "$hdr_file"
  fi
fi
if [[ -n "$out_file" && "$out_file" != /dev/null ]]; then printf '%s' "$body" > "$out_file"; fi
fmt="${fmt//'%{http_code}'/$code}"
fmt="${fmt//'%{content_type}'/application/json}"
printf '%s' "$fmt"
CURLSTUB
cat > "${SMK_BIN}/docker" <<'DOCKERSTUB'
#!/usr/bin/env bash
# Stub docker for smoke-check.sh. STUB_FOLD_RUNNING=0 leaves fold out of the running list;
# STUB_FOLD_PROVIDER=0 makes the in-container provider test fail; STUB_FOLD_PROVIDERS is
# GET /providers/embedding's body.
args="$*"
case "$args" in
  *" ps --services --status running"*)
    printf '%s\n' traefik ui gateway search-indexer qdrant
    if [[ "${STUB_FOLD_REFUSED:-0}" == "1" ]]; then
      [[ "${STUB_FOLD_RUNNING:-0}" == "1" ]] && printf '%s\n' fold
    elif [[ "${STUB_FOLD_RUNNING:-1}" == "1" ]]; then
      printf '%s\n' fold
    fi
    ;;
  *" ps -a --services"*) printf '%s\n' traefik ui gateway search-indexer fold qdrant ;;
  *" ps -a -q fold") echo "fold-cid" ;;
  "inspect -f {{.State.StartedAt}} fold-cid") echo "2026-12-18T10:00:00.000000000Z" ;;
  *" logs "*" fold")
    if [[ "${STUB_FOLD_REFUSED:-0}" == "1" ]]; then
      echo "FATAL: Fold will not start: this Docker is too old to limit Fold to your workspaces (it would see your keys). Update to Docker Engine 26.0 and Docker Compose 2.26 or later, then run docker compose up -d --force-recreate fold."
    fi
    # An older start's refusal: only shown when the read is not scoped to this start.
    if [[ "${STUB_FOLD_OLD_REFUSAL:-0}" == "1" && "$args" != *" --since 2026-12-18T10:00:00.000000000Z "* ]]; then
      echo "FATAL: Fold will not start: this Docker is too old to limit Fold to your workspaces (it would see your keys). Update to Docker Engine 26.0 and Docker Compose 2.26 or later, then run docker compose up -d --force-recreate fold."
    fi
    if [[ "${STUB_FOLD_QUOTED:-0}" == "1" ]]; then
      echo "INFO indexed a note quoting: FATAL: Fold will not start: this Docker is too old"
    fi
    ;;
  *"exec -T fold sh -c [ -n "*)
    [[ "${STUB_FOLD_PROVIDER:-1}" == "1" ]] || exit 1
    ;;
  *"exec -T fold curl -sf http://127.0.0.1:3030/health")
    [[ "${STUB_FOLD_REFUSED:-0}" == "1" ]] && exit 1
    # Fold not listening yet: fail the first STUB_FOLD_HEALTH_FAILS calls (counted in a file).
    if [[ -n "${STUB_FOLD_COUNT_FILE:-}" ]]; then
      n=$(( $(cat "$STUB_FOLD_COUNT_FILE" 2>/dev/null || echo 0) + 1 ))
      printf '%s\n' "$n" > "$STUB_FOLD_COUNT_FILE"
      (( n > ${STUB_FOLD_HEALTH_FAILS:-0} )) || exit 1
    fi
    exit 0
    ;;
  *"exec -T fold sh -c tok="*"/providers/embedding"*) printf '%s' "${STUB_FOLD_PROVIDERS:-}" ;;
  *"exec -T -u 1000:1000 fold sh -c "*"/proc/1/environ"*)
    if [[ -n "${STUB_FOLD_PID1_ENV_NAMES+x}" ]]; then
      printf '%s\n' "$STUB_FOLD_PID1_ENV_NAMES"
    else
      printf '%s\n' \
        ADMIN_API_KEY ADMIN_BOOTSTRAP_TOKEN DATABASE_PATH FILE_WATCHER_ENABLED \
        OPENROUTER_LLM_ENABLED PORT QDRANT_URL \
        LLM_PROVIDER_ARC_TYPE LLM_PROVIDER_ARC_BASE_URL LLM_PROVIDER_ARC_MODEL \
        LLM_PROVIDER_ARC_PRIORITY LLM_PROVIDER_ARC_API_KEY \
        GOOGLE_API_KEY OPENROUTER_API_KEY OLLAMA_URL
    fi
    ;;
  *"exec "*"fold"*"/proc/1/environ"*)
    exit 1
    ;;
  *"exec -T fold curl -s --max-time "*" http://127.0.0.1:3030/health/ready")
    ready_attempt=1
    if [[ -n "${STUB_FOLD_READY_COUNT_FILE:-}" ]]; then
      ready_attempt=$(( $(cat "$STUB_FOLD_READY_COUNT_FILE" 2>/dev/null || echo 0) + 1 ))
      printf '%s\n' "$ready_attempt" > "$STUB_FOLD_READY_COUNT_FILE"
    fi
    if [[ -n "${STUB_FOLD_READY_MAXTIME_LOG:-}" ]]; then
      max_t="${args#*--max-time }"
      max_t="${max_t%% *}"
      printf '%s\n' "$max_t" >> "$STUB_FOLD_READY_MAXTIME_LOG"
    fi
    if [[ -n "${STUB_FOLD_READY_UNKNOWN_TIMES:-}" ]] && (( ready_attempt <= STUB_FOLD_READY_UNKNOWN_TIMES )); then
      printf '%s' '{"ready":true,"checks":[{"name":"database","status":"healthy","latency_ms":1,"message":null},{"name":"qdrant","status":"healthy","latency_ms":2,"message":null},{"name":"embeddings","status":"unknown","latency_ms":0,"message":null}]}'
    else
      printf '%s' "${STUB_FOLD_READY:-}"
    fi
    ;;
  *"exec -T -u node gateway sh -c "*"models.list"*)
    if [[ "${STUB_GATEWAY_MODELS_RC:-0}" != "0" ]]; then
      exit "${STUB_GATEWAY_MODELS_RC}"
    fi
    if [[ -n "${STUB_GATEWAY_MODELS_JSON+x}" ]]; then
      # Run smoke-check.sh's real in-container JSON check against the stubbed models.list payload.
      cmd="${*: -1}"
      cmd="${cmd/PLAYER_ONE_NO_RESPAWN=1 node \/app\/1p.mjs gateway call models.list --json --timeout 10000/printf '%s' \"\$STUB_GATEWAY_MODELS_JSON\"}"
      sh -c "$cmd"
      exit $?
    fi
    ;;
esac
exit 0
DOCKERSTUB
chmod +x "${SMK_BIN}/curl" "${SMK_BIN}/docker"

PROVIDERS_NONE='[]'
PROVIDERS_OK='[{"id":"p1","name":"gemini","enabled":true,"priority":1,"search_priority":5,"auth_type":"api_key","has_api_key":true,"has_oauth_token":false,"oauth_token_expired":false,"config":{},"request_count":3,"token_count":40,"error_count":0,"last_error":null,"last_error_at":null}]'
PROVIDERS_ERRORS='[{"id":"p1","name":"gemini","enabled":true,"priority":1,"search_priority":5,"auth_type":"api_key","has_api_key":true,"has_oauth_token":false,"oauth_token_expired":false,"config":{},"request_count":3,"token_count":40,"error_count":3,"last_error":"400 API key not valid","last_error_at":"2026-12-18T12:00:00Z"}]'
PROVIDERS_DISABLED='[{"id":"p1","name":"gemini","enabled":false,"priority":1,"search_priority":5,"auth_type":"api_key","has_api_key":true,"has_oauth_token":false,"oauth_token_expired":false,"config":{},"request_count":0,"token_count":0,"error_count":0,"last_error":null,"last_error_at":null}]'
NO_PROVIDER_FAIL="[FAIL] Fold has no embedding provider, so Arc's memory search can't work. Put your key in .env as GOOGLE_API_KEY (a free key: https://aistudio.google.com/apikey), or set OPENROUTER_API_KEY or OLLAMA_URL instead, then run: docker compose up -d"

# The admin token goes to curl over stdin, never on its command line (host `ps` sees
# container processes): no "-H Authorization" in the smoke check or the README loops.
for f in smoke-check.sh README.md; do
  assert_not_contains "$(cat "${DEPLOY_DIR}/${f}")" '-H "Authorization: Bearer' "9q: ${f} keeps the Fold token off curl's command line"
done
assert_contains "$(cat "${DEPLOY_DIR}/smoke-check.sh")" "curl -s --max-time 10 -K - http://127.0.0.1:3030/providers/embedding" "9q: smoke-check sends the token header over stdin"

smoke() { PATH="${SMK_BIN}:$PATH" SMOKE_TIMEOUT_S="${SMOKE_TIMEOUT_S:-1}" "$@" "${SMK_DIR}/smoke-check.sh" http://arc.test 2>&1; }

rm -f "${WORK_ROOT}/fold-health-count"
set +e
out="$(smoke env STUB_FOLD_PROVIDER=0 STUB_FOLD_COUNT_FILE="${WORK_ROOT}/fold-health-count")"
rc=$?
set -e
assert_eq "$rc" "1" "9i: smoke-check fails when Fold has no embedding provider"
assert_contains "$out" "$NO_PROVIDER_FAIL" "9i: the FAIL line says how to add a provider"
assert_not_contains "$out" "=<" "9i: the FAIL line has no NAME=<value> shape for a redactor to eat"
assert_eq "$([[ -e "${WORK_ROOT}/fold-health-count" ]] && echo waited || echo no-wait)" "no-wait" "9i: a held Fold is not waited for"
set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_NONE")"
rc=$?
set -e
assert_eq "$rc" "1" "9i: smoke-check fails when Fold lists no embedding provider"
assert_contains "$out" "$NO_PROVIDER_FAIL" "9i: an empty provider list gives the same FAIL line"
set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_DISABLED")"
rc=$?
set -e
assert_eq "$rc" "1" "9i: smoke-check fails when Fold's only provider is disabled"
set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK")"
rc=$?
set -e
assert_eq "$rc" "0" "9i: smoke-check passes with an enabled provider"
assert_contains "$out" "[PASS] Fold has an embedding provider" "9i: smoke-check reports the provider"
assert_not_contains "$out" "[WARN]" "9i: no warning with a working provider"
set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_ERRORS")"
rc=$?
set -e
assert_eq "$rc" "0" "9i: a provider that has reported errors is a warning, not a failure"
assert_contains "$out" "[WARN] Fold's embedding provider has reported errors" "9i: smoke-check warns about provider errors"
set +e
out="$(smoke env STUB_FOLD_PROVIDERS="not json")"
rc=$?
set -e
assert_eq "$rc" "1" "9i: an unreadable provider list fails the smoke check"
assert_contains "$out" "[FAIL] Could not read Fold's embedding providers" "9i: smoke-check fails when it cannot read the list"
set +e
out="$(smoke env STUB_FOLD_RUNNING=0)"
rc=$?
set -e
assert_eq "$rc" "1" "9i: smoke-check fails when Fold is not running (it is part of Arc)"
assert_contains "$out" "[FAIL] Compose service 'fold' is not running" "9i: smoke-check names the missing fold service"
set +e
out="$(smoke env STUB_FOLD_RUNNING=0 SMOKE_CHECK_FOLD=0)"
rc=$?
set -e
assert_eq "$rc" "0" "9i: SMOKE_CHECK_FOLD=0 skips the Fold checks"

# Fold starts listening a few seconds after `docker compose up` returns: the smoke check waits for it.
rm -f "${WORK_ROOT}/fold-health-count"
set +e
out="$(SMOKE_TIMEOUT_S=20 smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_COUNT_FILE="${WORK_ROOT}/fold-health-count" STUB_FOLD_HEALTH_FAILS=2)"
rc=$?
set -e
assert_eq "$rc" "0" "9l: smoke-check waits for a Fold that comes up late"
assert_contains "$out" "[PASS] Fold container /health returned 200 (after " "9l: smoke-check says how long it waited for Fold"
assert_eq "$(cat "${WORK_ROOT}/fold-health-count" 2>/dev/null)" "3" "9l: smoke-check asked Fold until it answered"
assert_contains "$out" "[PASS] Fold has an embedding provider" "9l: the provider check still follows a late Fold"
rm -f "${WORK_ROOT}/fold-health-count"
set +e
out="$(SMOKE_TIMEOUT_S=3 smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_COUNT_FILE="${WORK_ROOT}/fold-health-count" STUB_FOLD_HEALTH_FAILS=1000)"
rc=$?
set -e
assert_eq "$rc" "1" "9l: smoke-check fails when Fold never answers"
assert_contains "$out" "[FAIL] Fold container /health check failed after waiting " "9l: Fold timeout says how long it waited"
assert_eq "$(( $(cat "${WORK_ROOT}/fold-health-count" 2>/dev/null || echo 0) > 1 ))" "1" "9l: smoke-check retried Fold before giving up"

# A Fold that refused a mount wider than workspaces: reported at once with the fix, and
# the rest of Arc still checks out.
smk_start=$SECONDS
set +e
out="$(PATH="${SMK_BIN}:$PATH" STUB_FOLD_REFUSED=1 SMOKE_TIMEOUT_S=60 "${SMK_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "9m: smoke-check fails when Fold refused to start"
assert_contains "$out" "[FAIL] Fold refused to start: this Docker is too old to limit Fold to your workspaces (it would see your keys). Update to Docker Engine 26.0 and Docker Compose 2.26 or later, then run docker compose up -d --force-recreate fold. Arc itself is running; only Fold memory search is off." "9m: smoke-check gives the refusal and the fix"
assert_contains "$out" "[PASS] Compose service 'gateway' is running" "9m: the gateway still checks out"
assert_contains "$out" "[PASS] Compose service 'ui' is running" "9m: the UI still checks out"
assert_eq "$(( SECONDS - smk_start < 20 ))" "1" "9m: smoke-check does not wait out its timeout on a refused Fold"
# The real refused state: the container is up (holding) and listed as running.
smk_start=$SECONDS
set +e
out="$(PATH="${SMK_BIN}:$PATH" STUB_FOLD_REFUSED=1 STUB_FOLD_RUNNING=1 SMOKE_TIMEOUT_S=60 "${SMK_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "9m: a refused Fold that is up and holding fails the smoke check"
assert_contains "$out" "[FAIL] Fold refused to start: this Docker is too old" "9m: a holding refused Fold is named"
assert_eq "$(( SECONDS - smk_start < 20 ))" "1" "9m: a holding refused Fold is reported at once"
# A healthy Fold that starts slowly, with an older start's refusal in its log, or a quote
# of the marker mid-line, must still be waited for and pass.
for mode in STUB_FOLD_OLD_REFUSAL STUB_FOLD_QUOTED; do
  rm -f "${WORK_ROOT}/fold-health-count"
  set +e
  out="$(PATH="${SMK_BIN}:$PATH" env "${mode}=1" STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_COUNT_FILE="${WORK_ROOT}/fold-health-count" \
    STUB_FOLD_HEALTH_FAILS=2 SMOKE_TIMEOUT_S=20 "${SMK_DIR}/smoke-check.sh" http://arc.test 2>&1)"
  rc=$?
  set -e
  assert_eq "$rc" "0" "9m: ${mode}: a slow healthy Fold still passes"
  assert_not_contains "$out" "Fold refused to start" "9m: ${mode}: no false refusal"
done

# 9r. smoke-check warns (passing, not failing) when Fold has an embedding provider
# but Arc has no connected chat model account; silent when connected or unreachable.
MODELS_NONE='{"models":[{"id":"anthropic/claude-sonnet-4","connected":false,"chatCapable":true}]}'
MODELS_CONNECTED='{"models":[{"id":"anthropic/claude-sonnet-4","connected":true,"chatCapable":true}]}'
MODELS_NONCHAT_ONLY='{"models":[{"id":"openai/gpt-image-1","connected":true,"chatCapable":false},{"id":"anthropic/claude-sonnet-4","connected":false,"chatCapable":true}]}'
AI_WAIT_WARN="[WARN] Waiting for an AI account. Indexing starts by itself within a minute of connecting one."

set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_GATEWAY_MODELS_JSON="$MODELS_NONE")"
rc=$?
set -e
assert_eq "$rc" "0" "9r: smoke-check passes when waiting for an AI account"
assert_contains "$out" "$AI_WAIT_WARN" "9r: smoke-check prints exact waiting-for-AI-account warning"
assert_contains "$out" "1 warning(s)" "9r: waiting-for-AI-account counts as a warning, not a failure"

set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_GATEWAY_MODELS_JSON="$MODELS_NONCHAT_ONLY")"
rc=$?
set -e
assert_eq "$rc" "0" "9r: smoke-check passes when only a non-chat model is connected"
assert_contains "$out" "$AI_WAIT_WARN" "9r: non-chat-only connected provider still warns"

set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_GATEWAY_MODELS_JSON="$MODELS_CONNECTED")"
rc=$?
set -e
assert_eq "$rc" "0" "9r: smoke-check passes with a connected AI chat model"
assert_not_contains "$out" "Waiting for an AI account" "9r: no warning when a chat model is connected"

set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_GATEWAY_MODELS_RC=1)"
rc=$?
set -e
assert_eq "$rc" "0" "9r: gateway RPC failure never fails smoke-check"
assert_not_contains "$out" "Waiting for an AI account" "9r: gateway RPC failure prints nothing extra"

set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_GATEWAY_MODELS_JSON='not-json')"
rc=$?
set -e
assert_eq "$rc" "0" "9r: unreadable models.list response never fails smoke-check"
assert_not_contains "$out" "Waiting for an AI account" "9r: unreadable models.list prints nothing extra"

# 9s. Bounded retry for GET / and UI security headers (late Traefik UI route after restore).
rm -f "${WORK_ROOT}/ui-count"
set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_UI_COUNT_FILE="${WORK_ROOT}/ui-count" STUB_UI_FAILS=2 SMOKE_UI_TIMEOUT_S=5)"
rc=$?
set -e
assert_eq "$rc" "0" "9s: smoke-check retries GET / when Traefik UI route registers late"
assert_eq "$(cat "${WORK_ROOT}/ui-count" 2>/dev/null)" "3" "9s: smoke-check retried GET / until attempt 3 succeeded"
assert_contains "$out" "[PASS] GET / served Web UI HTML (HTTP 200)" "9s: late GET / passes HTML check"
assert_contains "$out" "[PASS] Web UI sends Content-Security-Policy and X-Content-Type-Options: nosniff" "9s: late GET / passes header check"

rm -f "${WORK_ROOT}/ui-count"
set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_UI_COUNT_FILE="${WORK_ROOT}/ui-count" STUB_UI_MISSING_HEADERS_FAILS=2 SMOKE_UI_TIMEOUT_S=5)"
rc=$?
set -e
assert_eq "$rc" "0" "9s: smoke-check retries when UI security headers arrive late"
assert_eq "$(cat "${WORK_ROOT}/ui-count" 2>/dev/null)" "3" "9s: smoke-check retried UI headers until attempt 3 succeeded"

rm -f "${WORK_ROOT}/ui-count"
ui_start=$SECONDS
set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_UI_COUNT_FILE="${WORK_ROOT}/ui-count" STUB_UI_FAILS=100 SMOKE_UI_TIMEOUT_S=2)"
rc=$?
set -e
ui_elapsed=$((SECONDS - ui_start))
assert_eq "$rc" "1" "9s: persistent GET / 404 fails after bounded timeout"
assert_eq "$(( $(cat "${WORK_ROOT}/ui-count" 2>/dev/null || echo 0) > 1 ))" "1" "9s: persistent GET / 404 retried before failing"
assert_eq "$(( ui_elapsed <= 6 ))" "1" "9s: persistent GET / retry stays bounded (elapsed ${ui_elapsed}s)"
assert_contains "$out" "[FAIL] GET / did not serve expected Web UI HTML (HTTP 404)" "9s: persistent GET / reports 404 failure"
assert_contains "$out" "[FAIL] Web UI missing expected security headers" "9s: persistent GET / reports missing headers"

# 9t. Fold /health/ready embeddings probe status: degraded warns with Fold's message,
#     unknown retries up to SMOKE_FOLD_READY_TIMEOUT_S then passes quietly, older Fold passes as today.
READY_HEALTHY='{"ready":true,"checks":[{"name":"database","status":"healthy","latency_ms":1,"message":null},{"name":"qdrant","status":"healthy","latency_ms":2,"message":null},{"name":"embeddings","status":"healthy","latency_ms":3,"message":null,"last_probe_at":"2026-12-21T10:00:00Z"}]}'
READY_DEGRADED='{"ready":true,"checks":[{"name":"database","status":"healthy","latency_ms":1,"message":null},{"name":"qdrant","status":"healthy","latency_ms":2,"message":null},{"name":"embeddings","status":"degraded","latency_ms":4,"message":"Embedding probe failed: 400 \"API key\" not valid","last_probe_at":"2026-12-21T10:00:00Z"}]}'
READY_QDRANT_DEGRADED='{"ready":true,"checks":[{"name":"qdrant","status":"degraded","latency_ms":2,"message":"qdrant slow"},{"name":"embeddings","status":"healthy","latency_ms":3,"message":null}]}'
READY_OLDER_NO_EMBED='{"ready":true,"checks":[{"name":"database","status":"healthy","latency_ms":1,"message":null}]}'

set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_READY="$READY_HEALTHY")"
rc=$?
set -e
assert_eq "$rc" "0" "9t: healthy /health/ready embeddings passes"
assert_not_contains "$out" "[WARN]" "9t: healthy /health/ready embeddings emits no warning"

set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_READY="$READY_DEGRADED")"
rc=$?
set -e
assert_eq "$rc" "0" "9t: degraded /health/ready embeddings is a warning, not a failure"
assert_contains "$out" "[WARN] Fold's embedding provider has reported errors" "9t: degraded prints existing embedding warning"
assert_contains "$out" 'Embedding probe failed: 400 "API key" not valid' "9t: degraded warning includes Fold's message"
assert_contains "$out" "1 warning(s)" "9t: degraded counts as a warning"

# unknown -> retries and catches degraded once probe completes
rm -f "${WORK_ROOT}/fold-ready-count"
set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_READY="$READY_DEGRADED" \
  STUB_FOLD_READY_UNKNOWN_TIMES=2 STUB_FOLD_READY_COUNT_FILE="${WORK_ROOT}/fold-ready-count" \
  SMOKE_FOLD_READY_TIMEOUT_S=5 SMOKE_FOLD_READY_POLL_S=1)"
rc=$?
set -e
assert_eq "$rc" "0" "9t: unknown->degraded passes with warning"
assert_eq "$(cat "${WORK_ROOT}/fold-ready-count" 2>/dev/null)" "3" "9t: retried while embeddings status was unknown"
assert_contains "$out" 'Embedding probe failed: 400 "API key" not valid' "9t: warns once unknown resolves to degraded"

# unknown -> stays unknown until timeout, passing remaining time as curl --max-time, then passes quietly
rm -f "${WORK_ROOT}/fold-ready-count" "${WORK_ROOT}/fold-ready-maxtime.log"
set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" \
  STUB_FOLD_READY_UNKNOWN_TIMES=100 STUB_FOLD_READY_COUNT_FILE="${WORK_ROOT}/fold-ready-count" \
  STUB_FOLD_READY_MAXTIME_LOG="${WORK_ROOT}/fold-ready-maxtime.log" \
  SMOKE_FOLD_READY_TIMEOUT_S=2 SMOKE_FOLD_READY_POLL_S=1)"
rc=$?
set -e
assert_eq "$rc" "0" "9t: persistent unknown passes quietly after timeout"
assert_eq "$(( $(cat "${WORK_ROOT}/fold-ready-count" 2>/dev/null || echo 0) >= 2 ))" "1" "9t: persistent unknown retried before giving up"
assert_not_contains "$out" "[WARN]" "9t: persistent unknown emits no warning after timeout"
first_max_t="$(head -n 1 "${WORK_ROOT}/fold-ready-maxtime.log" 2>/dev/null || echo 0)"
last_max_t="$(tail -n 1 "${WORK_ROOT}/fold-ready-maxtime.log" 2>/dev/null || echo 0)"
assert_eq "$(( first_max_t >= 1 && first_max_t <= 2 ))" "1" "9t: curl --max-time is capped to remaining timeout (first=${first_max_t})"
assert_eq "$(( last_max_t >= 1 && last_max_t < first_max_t ))" "1" "9t: curl --max-time shrinks with remaining retry budget (first=${first_max_t} last=${last_max_t})"

# degraded message with raw control escapes, JSON control escapes, and >300 chars is sanitized and capped
long_pad="$(printf '%0*d' 320 0 | tr '0' 'x')"
esc_body="$(printf '{"ready":true,"checks":[{"name":"embeddings","status":"degraded","message":"err %b[31mred%b\\u001b[32m\\b\\f %sTAIL_OVERFLOW"}]}' '\033' '\007\010\177' "$long_pad")"
set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_READY="$esc_body")"
rc=$?
set -e
assert_eq "$rc" "0" "9t: escape-laden degraded message still exits 0 with warning"
warn_line="$(grep '^\[WARN\]' <<< "$out" | head -n 1)"
assert_contains "$warn_line" "[WARN] Fold's embedding provider has reported errors" "9t: escape-laden degraded prints embedding warning"
assert_not_contains "$warn_line" "TAIL_OVERFLOW" "9t: degraded message is capped at 300 characters"
warn_cntrl_bytes="$(printf '%s' "$warn_line" | LC_ALL=C tr -cd '[:cntrl:]' | wc -c | tr -d ' ')"
assert_eq "$warn_cntrl_bytes" "0" "9t: degraded warning strips all control characters"
assert_not_contains "$warn_line" '\u001b' "9t: degraded warning drops JSON-escaped control sequences"
warn_detail="${warn_line##*(}"
warn_detail="${warn_detail%)}"
assert_eq "${#warn_detail}" "300" "9t: degraded message detail is capped at exactly 300 characters"

# qdrant degraded does not trigger embeddings warning; older Fold without embeddings row passes quietly
set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_READY="$READY_QDRANT_DEGRADED")"
rc=$?
set -e
assert_eq "$rc" "0" "9t: qdrant degraded while embeddings healthy passes"
assert_not_contains "$out" "[WARN]" "9t: qdrant degraded does not trigger embeddings warning"

set +e
out="$(smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_READY="$READY_OLDER_NO_EMBED")"
rc=$?
set -e
assert_eq "$rc" "0" "9t: older Fold without embeddings row passes as today"
assert_not_contains "$out" "[WARN]" "9t: older Fold without embeddings row emits no warning"

# ============================================================================
# 10. Fold reads workspaces only, as the gateway's user; Docker version floor
# ============================================================================

echo "=== 10. Fold workspaces mount, uid, and Docker floor ==="

fold_block="$(awk '/^  fold:$/{on=1; print; next} on && /^  [a-z]/{exit} on{print}' "$COMPOSE_FILE")"
fold_volumes="$(awk '/^    volumes:$/{on=1; next} on && /^    [a-z_]+:/{exit} on && !/^ *#/{print}' <<< "$fold_block")"
# Exactly three mounts: Fold's own data, the read-only token volume, and the workspaces subpath of player-one-home, read-only.
assert_eq "$(grep -c -E '^      - ' <<< "$fold_volumes")" "3" "10a: fold has exactly three mounts"
assert_contains "$fold_volumes" "      - fold-data:/data" "10a: fold keeps fold-data at /data"
assert_contains "$fold_volumes" "      - fold-secret:/run/fold-secret:ro" "10a: fold mounts fold-secret read-only" # secret-scan-ok: fake test value or name only
expected_subpath_mount="      - type: volume
        source: player-one-home
        target: /player-one/workspaces
        read_only: true
        volume:
          subpath: workspaces
          nocopy: true"
# Multi-line block: compared as one string (grep -F would match any single line).
assert_eq "$([[ "$fold_volumes" == *"$expected_subpath_mount"* ]] && echo match || echo "no match")" "match" "10a: fold mounts only the workspaces subpath of player-one-home, read-only"
# Guard: nothing wider than workspaces ever reaches Fold (vault keys, auth stores, 1p.json, state).
assert_not_contains "$fold_block" "player-one-home:" "10a: fold never mounts the whole player-one-home volume"
assert_not_contains "$fold_block" "player-one-state" "10a: fold never mounts player-one-state"
assert_eq "$(grep -c -E '^ +subpath:' <<< "$fold_block")" "1" "10a: fold has one subpath mount"
assert_eq "$(grep -E '^ +subpath:' <<< "$fold_block" | sed -E 's/^ +subpath: *//')" "workspaces" "10a: the subpath is exactly workspaces"
# shellcheck disable=SC2016  # literal compose and shell text
assert_contains "$(cat "${DEPLOY_DIR}/start.sh")" 'export FOLD_WORKSPACE_PREFIX="${FOLD_WORKSPACE_PREFIX:-/player-one/workspaces}"' "10a: the gateway maps workspaces to where Fold mounts them"
# shellcheck disable=SC2016  # literal compose and shell text
assert_contains "$fold_block" 'export INDEXING_MAX_FILE_BYTES="$${INDEXING_MAX_FILE_BYTES:-2097152}"' "10a: fold skips files over 2 MiB by default"

# Entrypoint: Fold itself runs as 1000:1000 (never root, never the image's uid 999), with no new privileges.
# shellcheck disable=SC2016
fold_entry="$(grep -F -- "- 'refuse_wide_mount()" <<< "$fold_block" | head -n 1)"
assert_contains "$fold_entry" "exec setpriv --reuid=1000 --regid=1000 --clear-groups --no-new-privs /app/fold'" "10b: fold drops to uid:gid 1000:1000 to run Fold"
assert_not_contains "$fold_entry" "env -i" "10b: fold entrypoint does not use env -i (would expose secret values in argv)"
assert_not_contains "$fold_entry" "set --" "10b: fold entrypoint does not assemble secret values into positional argv"
assert_not_contains "$fold_entry" "su -s" "10b: fold no longer runs as the image's fold user"
assert_eq "$(grep -o '; exec setpriv ' <<< "$fold_entry" | wc -l | tr -d ' ')" "1" "10b: Fold is started once, by setpriv"
assert_eq "$(grep -o '; exec ' <<< "$fold_entry" | wc -l | tr -d ' ')" "1" "10b: setpriv is the only exec (both holds keep the shell as PID 1)"

# Ownership fix: run the entrypoint's own find/chown on a temp /data with chown stubbed.
FOWN_DIR="${WORK_ROOT}/fold-own"
FOWN_BIN="${WORK_ROOT}/fold-own-bin"
mkdir -p "${FOWN_DIR}/data/repos/proj" "$FOWN_BIN"
printf 'db\n' > "${FOWN_DIR}/data/fold.db"
printf 'x\n' > "${FOWN_DIR}/data/repos/proj/deep.txt"
mkdir -p "${FOWN_DIR}/outside"
printf 'not fold data\n' > "${FOWN_DIR}/outside/secret.txt"
ln -s "${FOWN_DIR}/outside" "${FOWN_DIR}/data/link-out"
cat > "${FOWN_BIN}/chown" <<'STUBEOF'
#!/usr/bin/env bash
printf '%s\n' "$@" >> "${FOWN_LOG:?}"
exit "${FOWN_RC:-0}"
STUBEOF
chmod +x "${FOWN_BIN}/chown"
# shellcheck disable=SC2016
own_line="${fold_entry#*- \'}"
own_line="${own_line%%\' #*}"
own_line="${own_line%\'}"
own_line="${own_line//\$\$/\$}"
own_line="${own_line//\'\'/\'}"
own_line="${own_line//\/data/${FOWN_DIR}/data}"
own_line="${own_line/exec setpriv --reuid=1000 --regid=1000 --clear-groups --no-new-privs \/app\/fold/echo FOLD-STARTED HOME=\$HOME}"
guard_base="$own_line"
mkdir -p "${FOWN_DIR}/player-one/workspaces"
own_line="${own_line//\/player-one/${FOWN_DIR}/player-one}"
run_own() {
  # $1: the uid:gid that counts as already owned (stands in for 1000:1000)
  local line="${own_line//-uid 1000/-uid ${1%%:*}}"
  line="${line//-gid 1000/-gid ${1##*:}}"
  env -i PATH="${FOWN_BIN}:$PATH" FOWN_LOG="${WORK_ROOT}/fold-own.log" FOWN_RC="${FOWN_RC:-0}" ADMIN_BOOTSTRAP_TOKEN=t OLLAMA_URL=http://ollama.test:11434 sh -c "$line" 2>&1
}
rm -f "${WORK_ROOT}/fold-own.log"
out="$(run_own 4242:4242 || true)"
own_log="$(cat "${WORK_ROOT}/fold-own.log" 2>/dev/null || true)"
assert_contains "$own_log" "1000:1000" "10b: entrypoint gives fold-data to 1000:1000"
assert_contains "$own_log" "${FOWN_DIR}/data/repos/proj/deep.txt" "10b: entrypoint re-owns files deep in fold-data, not only its top"
assert_contains "$own_log" "${FOWN_DIR}/data/fold.db" "10b: entrypoint re-owns fold.db"
assert_contains "$own_log" "-h" "10b: entrypoint never follows a symlink out of fold-data"
assert_not_contains "$own_log" "${FOWN_DIR}/outside/secret.txt" "10b: entrypoint never descends through a symlinked folder"
assert_contains "$out" "FOLD-STARTED HOME=${FOWN_DIR}/data" "10b: Fold starts after the ownership fix, with HOME in fold-data"
rm -f "${WORK_ROOT}/fold-own.log"
out="$(run_own "$(id -u):$(id -g)" || true)"
assert_eq "$([[ -s "${WORK_ROOT}/fold-own.log" ]] && echo touched || echo untouched)" "untouched" "10b: entrypoint leaves files already owned by Fold's user alone"
assert_contains "$out" "FOLD-STARTED" "10b: Fold starts when nothing needs re-owning"
rm -f "${WORK_ROOT}/fold-own.log"
set +e
out="$(FOWN_RC=1 run_own 4242:4242)"
rc=$?
set -e
assert_eq "$rc" "1" "10b: a failed ownership fix stops the container"
assert_contains "$out" "FATAL: cannot give" "10b: a failed ownership fix says so"
assert_not_contains "$out" "FOLD-STARTED" "10b: Fold never starts on data it cannot write"

# Wide-mount guard: Compose older than 2.26 ignores volume.subpath and mounts the whole
# home volume. Fold must refuse to start (before any chown) unless /player-one holds only
# workspaces/ and that folder is not the volume's root.
GUARD_MSG="FATAL: Fold will not start: this Docker is too old to limit Fold to your workspaces (it would see your keys). Update to Docker Engine 26.0 and Docker Compose 2.26 or later, then run docker compose up -d --force-recreate fold."
# A refusal holds the container with a TERM trap (never a bare `exec sleep` as PID 1,
# which ignores TERM, gets killed with 137, and breaks upgrade.sh backups); here it exits 3
# for the fast matrix, and one live run checks the real TERM exit.
# shellcheck disable=SC2016  # literal compose YAML text
assert_contains "$fold_entry" "then run docker compose up -d --force-recreate fold.\" >&2; trap ''kill \$\$fold_wait 2>/dev/null; exit 0'' TERM INT; sleep infinity & fold_wait=\$\$!; wait \$\$fold_wait; exit 0; }" "10e: a refusal holds the container up with a TERM trap instead of exiting into a restart loop"
assert_not_contains "$fold_entry" "exec sleep" "10e: no bare exec sleep as PID 1 (would ignore TERM and exit 137)"
run_guard() {
  # $1: the folder that stands in for /player-one
  local line="${guard_base//\/player-one/$1}"
  # shellcheck disable=SC2016  # literal shell snippet inside entrypoint
  local hold_trap="trap 'kill \$fold_wait 2>/dev/null; exit 0' TERM INT; sleep infinity & fold_wait=\$!; wait \$fold_wait; exit 0"
  line="${line/"$hold_trap"/exit 3}"
  rm -f "${WORK_ROOT}/fold-own.log"
  env -i PATH="${FOWN_BIN}:$PATH" FOWN_LOG="${WORK_ROOT}/fold-own.log" ADMIN_BOOTSTRAP_TOKEN=t OLLAMA_URL=http://ollama.test:11434 sh -c "$line" 2>&1
}
guard_refuses() {
  local label="$1" root="$2"
  set +e
  out="$(run_guard "$root")"
  rc=$?
  set -e
  assert_eq "$rc" "3" "10e: ${label}: Fold refuses to start"
  assert_contains "$out" "$GUARD_MSG" "10e: ${label}: says why and how to fix it"
  assert_not_contains "$out" "FOLD-STARTED" "10e: ${label}: Fold never starts"
  assert_eq "$([[ -s "${WORK_ROOT}/fold-own.log" ]] && echo chowned || echo untouched)" "untouched" "10e: ${label}: nothing is re-owned"
}
GR="${WORK_ROOT}/guard"
mkdir -p "${GR}/ok/workspaces/main/memory"
set +e
out="$(run_guard "${GR}/ok")"
rc=$?
set -e
assert_eq "$rc" "0" "10e: only workspaces/ mounted: Fold starts"
assert_contains "$out" "FOLD-STARTED" "10e: only workspaces/ mounted: Fold starts"
# The Compose 2.25 case: the whole home volume shows up at /player-one/workspaces.
mkdir -p "${GR}/whole/workspaces/vault-keys" "${GR}/whole/workspaces/workspaces/main" "${GR}/whole/workspaces/agents"
ln -s /data/state/1p.json "${GR}/whole/workspaces/1p.json"
guard_refuses "whole home volume at workspaces" "${GR}/whole"
# Live TERM check on the real refusal hold (not substituted to exit 3): must stop at once with exit 0.
guard_term_line="${guard_base//\/player-one/${GR}/whole}"
guard_term_line="${guard_term_line//sleep infinity &/sleep 30 \&}"
GUARD_TERM_OUT="${WORK_ROOT}/guard-term.out"
env -i PATH="${FOWN_BIN}:$PATH" FOWN_LOG="${WORK_ROOT}/fold-own.log" ADMIN_BOOTSTRAP_TOKEN=t OLLAMA_URL=http://ollama.test:11434 \
  sh -c "$guard_term_line" > "$GUARD_TERM_OUT" 2>&1 &
guard_pid=$!
guard_held=0
sleep 1
kill -0 "$guard_pid" 2>/dev/null && guard_held=1
guard_start=$SECONDS
kill -TERM "$guard_pid" 2>/dev/null
set +e
wait "$guard_pid"
guard_rc=$?
set -e
guard_secs=$((SECONDS - guard_start))
guard_out="$(cat "$GUARD_TERM_OUT")"
assert_eq "$guard_held" "1" "10e: refusal hold stays up until stopped"
assert_eq "$guard_rc" "0" "10e: refusal hold stops with exit 0 on TERM (docker compose stop, upgrade backups)"
assert_eq "$(( guard_secs <= 1 ))" "1" "10e: refusal hold stops at once on TERM (not after a 10 s kill)"
assert_contains "$guard_out" "$GUARD_MSG" "10e: refusal hold prints the refusal message"
assert_not_contains "$guard_out" "FOLD-STARTED" "10e: refusal hold never starts Fold"
mkdir -p "${GR}/keys-only/workspaces/vault-keys"
guard_refuses "vault-keys inside workspaces" "${GR}/keys-only"
mkdir -p "${GR}/link-only/workspaces"
ln -s /data/state/1p.json "${GR}/link-only/workspaces/1p.json"
guard_refuses "dangling 1p.json link inside workspaces" "${GR}/link-only"
mkdir -p "${GR}/nested/workspaces/workspaces"
guard_refuses "workspaces inside workspaces" "${GR}/nested"
mkdir -p "${GR}/beside-json/workspaces"
printf '{}\n' > "${GR}/beside-json/1p.json"
guard_refuses "1p.json beside workspaces" "${GR}/beside-json"
mkdir -p "${GR}/beside-keys/workspaces" "${GR}/beside-keys/vault-keys"
guard_refuses "vault-keys beside workspaces" "${GR}/beside-keys"
guard_refuses "no /player-one at all" "${GR}/missing"
mkdir -p "${GR}/file"
printf 'x\n' > "${GR}/file/workspaces"
guard_refuses "workspaces is a file" "${GR}/file"
mkdir -p "${GR}/empty"
guard_refuses "empty /player-one" "${GR}/empty"
mkdir -p "${GR}/dotfile/workspaces"
printf 'v4\n' > "${GR}/dotfile/.player-one-volume-ownership-v4"
guard_refuses "a dotfile beside workspaces" "${GR}/dotfile"
mkdir -p "${GR}/ws-link" "${GR}/elsewhere"
ln -s "${GR}/elsewhere" "${GR}/ws-link/workspaces"
guard_refuses "workspaces is a symlink" "${GR}/ws-link"
ln -s "${GR}/ok" "${GR}/root-link"
guard_refuses "/player-one is a symlink" "${GR}/root-link"
if [[ "$(id -u)" != "0" ]]; then
  mkdir -p "${GR}/closed/workspaces"
  chmod 000 "${GR}/closed"
  guard_refuses "a /player-one it cannot list" "${GR}/closed"
  chmod 755 "${GR}/closed"
  mkdir -p "${GR}/closed-ws/workspaces/vault-keys"
  chmod 000 "${GR}/closed-ws/workspaces"
  guard_refuses "a workspaces folder it cannot list" "${GR}/closed-ws"
  chmod 755 "${GR}/closed-ws/workspaces"
fi

# Docker floor: install.sh and upgrade.sh stop before changing anything on an old Docker.
FLOOR_BIN="${WORK_ROOT}/floor-bin"
FLOOR_STATE="${WORK_ROOT}/floor-state"
COLIMA_BIN="${WORK_ROOT}/colima-bin"
make_docker_stub "$FLOOR_BIN" "$FLOOR_STATE"
mkdir -p "$COLIMA_BIN"
cat > "${FLOOR_BIN}/dpkg-query" <<'STUBEOF'
#!/usr/bin/env bash
pkg="${!#}"
for p in ${STUB_DPKG_PKGS:-}; do
  if [[ "$p" == "$pkg" ]]; then
    printf 'install ok installed'
    exit 0
  fi
done
exit 1
STUBEOF
printf '#!/usr/bin/env bash\nexit 0\n' > "${COLIMA_BIN}/colima"
# Package managers that must never run when Docker is too old: each logs its call.
for pm in sudo apt-get brew; do
  # shellcheck disable=SC2016  # the stub's own text stays literal
  printf '#!/usr/bin/env bash\nprintf "%%s %%s\\n" "%s" "$*" >> "${STUB_DOCKER_STATE:?}/pkg.log"\nexit 0\n' "$pm" > "${FLOOR_BIN}/${pm}"
  chmod +x "${FLOOR_BIN}/${pm}"
done
chmod +x "${FLOOR_BIN}/dpkg-query" "${COLIMA_BIN}/colima"
floor_install() {
  local os="$1" dir="$2"
  shift 2
  # shellcheck disable=SC2086  # FLOOR_ARGS is a list of extra flags
  PATH="${FLOOR_BIN}:$PATH" STUB_DOCKER_STATE="$FLOOR_STATE" \
    ARC_INSTALL_OS_OVERRIDE="$os" ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    "$@" "${DEPLOY_DIR}/install.sh" --non-interactive --skip-smoke --dir "$dir" \
    --tarball-url "file://${TGZ_410}" --password-file "$PW_FILE" --no-voice --with-fold "${PROV[@]}" ${FLOOR_ARGS:-} 2>&1
}
floor_refused() {
  # $1 label, $2 install dir, rest: env assignments for the stub
  local label="$1" dir="$2"
  shift 2
  rm -f "${FLOOR_STATE}/docker.log" "${FLOOR_STATE}/pkg.log"
  set +e
  out="$(floor_install "${FLOOR_OS:-linux}" "$dir" env "$@")"
  rc=$?
  set -e
  assert_eq "$rc" "1" "10c: ${label}: install.sh stops"
  assert_contains "$out" "Arc needs Docker Engine 26.0.0 or later and Docker Compose 2.26.0 or later." "10c: ${label}: says what is needed"
  assert_contains "$out" "Nothing was changed. Update Docker, then run this again." "10c: ${label}: says nothing changed"
  assert_eq "$([[ -e "$dir" ]] && echo exists || echo absent)" "absent" "10c: ${label}: no install folder, no .env"
  assert_eq "$(grep -c -E '^compose( .*)? (pull|up)( |$)' "${FLOOR_STATE}/docker.log" 2>/dev/null || true)" "0" "10c: ${label}: nothing pulled or started"
}
floor_refused "old engine" "${WORK_ROOT}/floor-old-engine" STUB_ENGINE_VERSION=25.0.3
assert_contains "$out" "This computer has Docker Engine 25.0.3 and Docker Compose 2.30.0." "10c: old engine: names the versions found"
floor_refused "old compose" "${WORK_ROOT}/floor-old-compose" STUB_COMPOSE_VERSION=v2.24.6
assert_contains "$out" "This computer has Docker Engine 28.5.1 and Docker Compose 2.24.6." "10c: old compose: names the versions found"
assert_contains "$out" "Follow https://docs.docker.com/engine/install/ for your Linux distribution." "10c: other Linux: points to Docker's install docs"
floor_refused "docker.io" "${WORK_ROOT}/floor-dockerio" STUB_ENGINE_VERSION=24.0.7 STUB_DPKG_PKGS=docker.io
assert_contains "$out" "Debian/Ubuntu docker.io package: Docker's own packages replace it." "10c: docker.io: names the replacement"
assert_contains "$out" "--install-docker does not do this" "10c: docker.io: does not offer --install-docker"
floor_refused "docker-ce" "${WORK_ROOT}/floor-dockerce" STUB_COMPOSE_VERSION=v2.21.0 STUB_DPKG_PKGS="docker-ce docker-compose-plugin"
assert_contains "$out" 'sudo apt-get install --only-upgrade docker-ce docker-ce-cli docker-compose-plugin' "10c: Docker's apt repository: gives the upgrade command"
floor_refused "Desktop" "${WORK_ROOT}/floor-desktop" STUB_ENGINE_VERSION=25.0.5 STUB_DOCKER_OS="Docker Desktop"
assert_contains "$out" "Docker Desktop: update it from its menu" "10c: Docker Desktop: says to update the app"
FLOOR_OS=macos floor_refused "macOS Colima" "${WORK_ROOT}/floor-colima" PATH="${COLIMA_BIN}:${FLOOR_BIN}:$PATH" STUB_ENGINE_VERSION=24.0.9
# shellcheck disable=SC2016  # literal compose and shell text
assert_contains "$out" 'brew upgrade colima docker docker-compose`, then `colima update`' "10c: macOS Colima: gives the brew and colima commands"
assert_contains "$out" "including Arc's data, so back up Arc first" "10c: macOS Colima: warns before colima delete"
FLOOR_OS=macos floor_refused "macOS other" "${WORK_ROOT}/floor-macother" STUB_COMPOSE_VERSION=v2.20.2
assert_contains "$out" "Update your Docker app, or install Docker Desktop" "10c: macOS without Colima: says to update the Docker app"

# A current Docker passes the floor silently; an unreadable version warns and carries on.
rm -f "${FLOOR_STATE}/docker.log"
set +e
out="$(floor_install linux "${WORK_ROOT}/floor-ok" env STUB_ENGINE_VERSION=26.0.0 STUB_COMPOSE_VERSION=v2.26.0)"
rc=$?
set -e
assert_eq "$rc" "0" "10c: Engine 26.0.0 and Compose 2.26.0 pass the floor"
assert_not_contains "$out" "Arc needs Docker Engine" "10c: no floor message on a current Docker"
assert_contains "$(cat "${FLOOR_STATE}/docker.log" 2>/dev/null)" "compose pull" "10c: install carries on past the floor"
set +e
out="$(floor_install linux "${WORK_ROOT}/floor-unknown" env STUB_ENGINE_VERSION=unknown)"
rc=$?
set -e
assert_eq "$rc" "0" "10c: an unreadable Engine version does not block the install"
assert_contains "$out" "Warning: could not read the Docker Engine or Compose version" "10c: an unreadable version is warned about"

# An old Engine without the Compose plugin stops before any package manager runs.
FLOOR_ARGS=--install-docker floor_refused "old engine, no Compose, Linux" "${WORK_ROOT}/floor-nocompose-linux" STUB_ENGINE_VERSION=20.10.24 STUB_COMPOSE_MISSING=1 STUB_DPKG_PKGS=docker.io
assert_contains "$out" "This computer has Docker Engine 20.10.24 and Docker Compose unknown." "10c: old engine, no Compose, Linux: names what it found"
assert_eq "$(cat "${FLOOR_STATE}/pkg.log" 2>/dev/null || true)" "" "10c: old engine, no Compose, Linux: no apt-get or sudo ran"
FLOOR_OS=macos FLOOR_ARGS=--install-docker floor_refused "old engine, no Compose, macOS" "${WORK_ROOT}/floor-nocompose-mac" STUB_ENGINE_VERSION=24.0.9 STUB_COMPOSE_MISSING=1
assert_eq "$(cat "${FLOOR_STATE}/pkg.log" 2>/dev/null || true)" "" "10c: old engine, no Compose, macOS: no brew ran"
# One version unreadable never hides the other being too old.
floor_refused "old engine, unreadable Compose" "${WORK_ROOT}/floor-oldeng-devcomp" STUB_ENGINE_VERSION=25.0.3 STUB_COMPOSE_VERSION=dev
assert_contains "$out" "This computer has Docker Engine 25.0.3 and Docker Compose unknown." "10c: old engine, unreadable Compose: names what it found"
floor_refused "unreadable engine, old Compose" "${WORK_ROOT}/floor-deveng-oldcomp" STUB_ENGINE_VERSION=dev STUB_COMPOSE_VERSION=v2.20.0
assert_contains "$out" "This computer has Docker Engine unknown and Docker Compose 2.20.0." "10c: unreadable engine, old Compose: names what it found"
# Odd version strings: suffixes and two-part versions read right; text is never run.
set +e
out="$(floor_install linux "${WORK_ROOT}/floor-odd-ok" env STUB_ENGINE_VERSION=26.0 STUB_COMPOSE_VERSION=v2.26.0-desktop.1)"
rc=$?
set -e
assert_eq "$rc" "0" "10c: Engine 26.0 and Compose v2.26.0-desktop.1 pass the floor"
set +e
out="$(floor_install linux "${WORK_ROOT}/floor-odd-ubuntu" env STUB_ENGINE_VERSION=26.1.3-0ubuntu1)"
rc=$?
set -e
assert_eq "$rc" "0" "10c: Engine 26.1.3-0ubuntu1 passes the floor"
# shellcheck disable=SC2016  # the command text must stay literal
floor_refused "version text with a command" "${WORK_ROOT}/floor-odd-cmd" STUB_ENGINE_VERSION='$(touch '"${WORK_ROOT}"'/floor-ran) 25.0.0'
assert_contains "$out" "This computer has Docker Engine 25.0.0 and" "10c: version text with a command: reads the number"
assert_eq "$([[ -e "${WORK_ROOT}/floor-ran" ]] && echo ran || echo "not run")" "not run" "10c: version text is never run"

# upgrade.sh: an old Docker stops before the backup, the pull, or any file change.
UFLOOR_DIR="${WORK_ROOT}/floor-ok"
env_before="$(sha256sum "${UFLOOR_DIR}/.env" | cut -d' ' -f1)"
files_before="$(cd "$UFLOOR_DIR" && find . -print | LC_ALL=C sort)"
rm -f "${FLOOR_STATE}/docker.log"
set +e
out="$(PATH="${FLOOR_BIN}:$PATH" STUB_DOCKER_STATE="$FLOOR_STATE" STUB_ENGINE_VERSION=25.0.3 STUB_DPKG_PKGS=docker.io \
  ARC_UPGRADE_SKIP_NOTES_API=1 "${UFLOOR_DIR}/upgrade.sh" v4.2.0 --dir "$UFLOOR_DIR" --tarball-url "file://${TGZ_420}" --backup 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "10d: upgrade.sh stops on an old Docker"
assert_contains "$out" "This computer has Docker Engine 25.0.3 and Docker Compose 2.30.0." "10d: upgrade.sh names the versions found"
assert_contains "$out" "Debian/Ubuntu docker.io package" "10d: upgrade.sh gives the fix for this computer"
assert_eq "$(sha256sum "${UFLOOR_DIR}/.env" | cut -d' ' -f1)" "$env_before" "10d: upgrade.sh leaves .env unchanged"
assert_eq "$(cd "$UFLOOR_DIR" && find . -print | LC_ALL=C sort)" "$files_before" "10d: upgrade.sh adds no backup or file"
for verb in pull stop up; do
  assert_eq "$(grep -c -E "^compose( .*)? ${verb}( |\$)" "${FLOOR_STATE}/docker.log" 2>/dev/null || true)" "0" "10d: upgrade.sh runs no docker compose ${verb}"
done
assert_eq "$(grep -c -E '^run ' "${FLOOR_STATE}/docker.log" 2>/dev/null || true)" "0" "10d: upgrade.sh starts no backup container"
for pair in "25.0.3 dev Engine 25.0.3 and Docker Compose unknown" "dev v2.20.0 Engine unknown and Docker Compose 2.20.0"; do
  read -r ueng ucomp uwant <<< "$pair"
  set +e
  out="$(PATH="${FLOOR_BIN}:$PATH" STUB_DOCKER_STATE="$FLOOR_STATE" STUB_ENGINE_VERSION="$ueng" STUB_COMPOSE_VERSION="$ucomp" \
    ARC_UPGRADE_SKIP_NOTES_API=1 "${UFLOOR_DIR}/upgrade.sh" v4.2.0 --dir "$UFLOOR_DIR" --tarball-url "file://${TGZ_420}" --backup 2>&1)"
  rc=$?
  set -e
  assert_eq "$rc" "1" "10d: upgrade.sh stops on ${ueng} / ${ucomp}"
  assert_contains "$out" "This computer has Docker ${uwant}." "10d: upgrade.sh names ${ueng} / ${ucomp}"
done
assert_eq "$(sha256sum "${UFLOOR_DIR}/.env" | cut -d' ' -f1)" "$env_before" "10d: .env still unchanged after the partly unreadable runs"

# ============================================================================
# 11. Browser gateway URL: the UI's websocket must reach /ws
# ============================================================================
# The runtime hands PLAYER_ONE_GATEWAY_URL to the browser as is when it is set,
# and the UI opens exactly that. Traefik sends only /ws to the gateway; a bare
# origin lands on the UI container. When the variable reaches the runtime empty,
# the runtime derives ws(s)://<public host>/ws from PLAYER_ONE_PUBLIC_URL
# (runtime/src/gateway/player-one-auth-service.ts, resolvePlayerOneGatewayUrl).

echo "=== 11. Browser gateway URL ==="

gateway_block="$(awk '/^  gateway:$/{on=1; print; next} on && /^  [a-z]/{exit} on{print}' "$COMPOSE_FILE")"
assert_contains "$gateway_block" "      - path: .env" "11a: gateway service loads PLAYER_ONE_GATEWAY_URL from .env via env_file"
assert_not_contains "$gateway_block" "PLAYER_ONE_GATEWAY_URL:" "11a: gateway service does not override PLAYER_ONE_GATEWAY_URL from host shell"

# With env_file loading .env, PLAYER_ONE_GATEWAY_URL arrives only if set in .env;
# then start.sh applies its own fallback line.
gw_runtime_value() {
  # shellcheck disable=SC2016
  env -i PATH="$PATH" "$@" bash -c '
    eval "$(grep -E "^export PLAYER_ONE_GATEWAY_URL=" "$1")"
    printf "%s" "$PLAYER_ONE_GATEWAY_URL"
  ' _ "${DEPLOY_DIR}/start.sh"
}
for gw_public in "http://localhost:8080" "https://arc.example.com"; do
  gw_got="$(gw_runtime_value PLAYER_ONE_PUBLIC_URL="$gw_public")"
  if [[ -z "$gw_got" || "$gw_got" == */ws ]]; then gw_ok=yes; else gw_ok="no (got: ${gw_got})"; fi
  assert_eq "$gw_ok" "yes" "11b: default install at ${gw_public} hands the runtime an empty URL or one ending in /ws"
done
gw_got="$(gw_runtime_value PLAYER_ONE_PUBLIC_URL="http://localhost:8080" PLAYER_ONE_GATEWAY_URL="wss://arc.example.com/ws")"
assert_eq "$gw_got" "wss://arc.example.com/ws" "11c: an operator-set PLAYER_ONE_GATEWAY_URL reaches the runtime unchanged"

# An upgrade runs the installed upgrade.sh and keeps .env, so the fix must not
# depend on a .env line: neither script may write the key.
assert_not_contains "$(awk '/^write_env_file\(\) \{$/{on=1} on{print} on && /^\}$/{exit}' "${DEPLOY_DIR}/install.sh")" "PLAYER_ONE_GATEWAY_URL" "11d: install.sh writes no PLAYER_ONE_GATEWAY_URL to .env"
assert_not_contains "$(grep -E 'set_env_value|printf.*=' "${DEPLOY_DIR}/upgrade.sh")" "PLAYER_ONE_GATEWAY_URL" "11d: upgrade.sh writes no PLAYER_ONE_GATEWAY_URL to .env"

# ============================================================================
# 12. .env-only secrets and Fold wiring (hostile shell exports)
# ============================================================================

echo "=== 12. .env-only secrets and Fold wiring ==="

# 12a. Static compose checks: covered services read .env via optional env_file,
#      no covered secret or wiring variable is interpolated from the shell, and
#      cross-service secrets are cleared in each service's environment block.
for svc in gateway search-indexer fold; do
  svc_block="$(service_block "$svc")"
  assert_contains "$svc_block" "    env_file:
      - path: .env
        required: false" "12a: ${svc} loads .env via optional env_file"
done
voice_block="$(service_block voice-bot)"
assert_not_contains "$voice_block" "env_file:" "12a: voice-bot does not attach env_file (needs no .env secrets)"

COVERED_ENV_ONLY_VARS=(
  FOLD_URL
  FOLD_TOKEN
  FOLD_WORKSPACE_PREFIX
  ADMIN_BOOTSTRAP_TOKEN
  ADMIN_API_KEY
  LLM_PROVIDER_ARC_API_KEY
  PLAYER_ONE_GATEWAY_TOKEN
  PLAYER_ONE_INTERNAL_SECRET
  PLAYER_ONE_SEED_USERNAME
  PLAYER_ONE_SEED_PASSWORD
  PLAYER_ONE_PUBLIC_URL
  PLAYER_ONE_GATEWAY_URL
  PLAYER_ONE_CONTENT_URL
  PLAYER_ONE_ROUTER_URL
  SEARCH_INDEXER_API_KEY
  GOOGLE_API_KEY
  OPENROUTER_API_KEY
  OLLAMA_URL
  INDEXING_MAX_FILE_BYTES
  INDEXING_CONCURRENCY
  CHUNK_SUMMARY_CONCURRENCY
  LLM_REQUEST_TIMEOUT_SECS
  VOICE_BOT_URL
  VOICE_BOT_PUBLIC_URL
  ANTHROPIC_API_KEY
  OPENAI_API_KEY
  TELEGRAM_BOT_TOKEN
  DISCORD_BOT_TOKEN
  SLACK_BOT_TOKEN
  SLACK_APP_TOKEN
)

for var in "${COVERED_ENV_ONLY_VARS[@]}"; do
  if grep -Eq "(^|[^$])\\\$\{${var}([:?+-]|\})" "$COMPOSE_FILE"; then
    fail "12a: docker-compose.yml must not interpolate ${var} from host shell"
  else
    pass "12a: docker-compose.yml has no shell interpolation for ${var}"
  fi
done

# Every remaining ${VAR...} interpolation in docker-compose.yml (excluding $$
# escaped container-shell expansions) must be in the explicit shell-settable allowlist.
SHELL_ALLOWED_INTERP="^(ARC_VERSION|PLAYER_ONE_GATEWAY_IMAGE|PLAYER_ONE_UI_IMAGE|PLAYER_ONE_SEARCH_INDEXER_IMAGE|PLAYER_ONE_VOICE_BOT_IMAGE|TRAEFIK_IMAGE|FOLD_VERSION|FOLD_IMAGE|QDRANT_IMAGE|HTTP_PORT|PLAYER_ONE_CONTENT_HOST|PLAYER_ONE_ROUTER_HOST|VITE_API_URL|VITE_SITE_URL|VITE_AUTH_MODE|VITE_ENABLE_DEVELOPMENT|VOICE_BOT_LOG_LEVEL)$"
unexpected_interp="$(
  sed 's/\$\$//g' "$COMPOSE_FILE" \
    | grep -oE '\$\{[A-Za-z_][A-Za-z0-9_]*' \
    | sed 's/^\${//' \
    | sort -u \
    | grep -Ev "$SHELL_ALLOWED_INTERP" || true
)"
assert_eq "$unexpected_interp" "" "12a: only documented shell-settable image/structural variables use Compose interpolation"

# Cross-service isolation in docker-compose.yml environment blocks.
gateway_block="$(service_block gateway)"
for var in GOOGLE_API_KEY OPENROUTER_API_KEY OLLAMA_URL; do
  assert_contains "$gateway_block" "      ${var}: \"\"" "12a: gateway clears Fold embedding key ${var} from env_file"
done
fold_block="$(service_block fold)"
for var in ADMIN_BOOTSTRAP_TOKEN ADMIN_API_KEY LLM_PROVIDER_ARC_API_KEY PLAYER_ONE_INTERNAL_SECRET PLAYER_ONE_SEED_USERNAME PLAYER_ONE_SEED_PASSWORD SEARCH_INDEXER_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY TELEGRAM_BOT_TOKEN DISCORD_BOT_TOKEN SLACK_BOT_TOKEN SLACK_APP_TOKEN; do
  assert_contains "$fold_block" "      ${var}: \"\"" "12a: fold clears ${var} in container environment"
done
indexer_block="$(service_block search-indexer)"
for var in PLAYER_ONE_GATEWAY_TOKEN PLAYER_ONE_INTERNAL_SECRET PLAYER_ONE_SEED_USERNAME PLAYER_ONE_SEED_PASSWORD FOLD_TOKEN GOOGLE_API_KEY OPENROUTER_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY TELEGRAM_BOT_TOKEN DISCORD_BOT_TOKEN SLACK_BOT_TOKEN SLACK_APP_TOKEN; do
  assert_contains "$indexer_block" "      ${var}: \"\"" "12a: search-indexer clears ${var} in container environment"
done

# 12b. Fold entrypoint derives ADMIN_BOOTSTRAP_TOKEN, ADMIN_API_KEY, and
#      LLM_PROVIDER_ARC_API_KEY from .env's FOLD_TOKEN / PLAYER_ONE_GATEWAY_TOKEN,
#      defaults INDEXING_MAX_FILE_BYTES, and strips non-Fold secrets before exec.
set +e
entry_env="$(run_entry FOLD_TOKEN=fold_dotenv99_good PLAYER_ONE_GATEWAY_TOKEN=gw_dotenv_tok ADMIN_BOOTSTRAP_TOKEN= ADMIN_API_KEY= LLM_PROVIDER_ARC_API_KEY= GOOGLE_API_KEY=gk_good OPENAI_API_KEY= PLAYER_ONE_SEED_PASSWORD=should_not_leak)" # secret-scan-ok: fake test value
rc=$?
set -e
assert_eq "$rc" "0" "12b: fold entrypoint starts when FOLD_TOKEN comes from .env"
assert_contains "$entry_env" "ADMIN_BOOTSTRAP_TOKEN=fold_dotenv99_good" "12b: fold entrypoint maps FOLD_TOKEN to ADMIN_BOOTSTRAP_TOKEN" # secret-scan-ok: fake test value
assert_contains "$entry_env" "ADMIN_API_KEY=fold_dotenv99_good" "12b: fold entrypoint maps FOLD_TOKEN to ADMIN_API_KEY" # secret-scan-ok: fake test value
assert_contains "$entry_env" "LLM_PROVIDER_ARC_API_KEY=gw_dotenv_tok" "12b: fold entrypoint maps PLAYER_ONE_GATEWAY_TOKEN to LLM_PROVIDER_ARC_API_KEY" # secret-scan-ok: fake test value
assert_contains "$entry_env" "INDEXING_MAX_FILE_BYTES=2097152" "12b: fold entrypoint defaults INDEXING_MAX_FILE_BYTES to 2 MiB"
assert_not_contains "$entry_env" "OPENAI_API_KEY=" "12b: fold entrypoint unsets OPENAI_API_KEY before exec"
assert_not_contains "$entry_env" "PLAYER_ONE_SEED_PASSWORD=" "12b: fold entrypoint unsets PLAYER_ONE_SEED_PASSWORD before exec"
assert_not_contains "$entry_env" "FOLD_TOKEN=" "12b: fold entrypoint unsets FOLD_TOKEN after mapping"
assert_not_contains "$entry_env" "PLAYER_ONE_GATEWAY_TOKEN=" "12b: fold entrypoint unsets PLAYER_ONE_GATEWAY_TOKEN after mapping"
set +e
entry_env="$(run_entry FOLD_TOKEN=fold_dotenv99_good GOOGLE_API_KEY=gk_good INDEXING_MAX_FILE_BYTES=5242880 INDEXING_CONCURRENCY= CHUNK_SUMMARY_CONCURRENCY= LLM_REQUEST_TIMEOUT_SECS=)" # secret-scan-ok: fake test value
rc=$?
set -e
assert_eq "$rc" "0" "12b: fold entrypoint starts with custom INDEXING_MAX_FILE_BYTES"
assert_contains "$entry_env" "INDEXING_MAX_FILE_BYTES=5242880" "12b: fold entrypoint preserves custom INDEXING_MAX_FILE_BYTES from .env"
for var in INDEXING_CONCURRENCY CHUNK_SUMMARY_CONCURRENCY LLM_REQUEST_TIMEOUT_SECS; do
  assert_not_contains "$entry_env" "${var}=" "12b: fold entrypoint unsets empty ${var}"
done
set +e
entry_env="$(run_entry FOLD_TOKEN=fold_dotenv99_good GOOGLE_API_KEY=gk_good INDEXING_CONCURRENCY=1 CHUNK_SUMMARY_CONCURRENCY=2 LLM_REQUEST_TIMEOUT_SECS=300)" # secret-scan-ok: fake test value
rc=$?
set -e
assert_eq "$rc" "0" "12b: fold entrypoint starts with custom concurrency and LLM timeout"
assert_contains "$entry_env" "INDEXING_CONCURRENCY=1" "12b: fold entrypoint preserves INDEXING_CONCURRENCY from .env"
assert_contains "$entry_env" "CHUNK_SUMMARY_CONCURRENCY=2" "12b: fold entrypoint preserves CHUNK_SUMMARY_CONCURRENCY from .env"
assert_contains "$entry_env" "LLM_REQUEST_TIMEOUT_SECS=300" "12b: fold entrypoint preserves LLM_REQUEST_TIMEOUT_SECS from .env"

# 12b2. start.sh compose bootstrap defaults Fold wiring when absent from .env,
#       preserves explicit .env values, clears Fold embedding keys, and refuses
#       missing required gateway settings.
compose_env_fn="$(awk '/^apply_compose_env_defaults\(\) \{$/{on=1} on{print} on && /^\}$/{exit}' "${DEPLOY_DIR}/start.sh")"
if [[ "$compose_env_fn" == *"apply_compose_env_defaults() {"* ]]; then
  pass "12b2: start.sh apply_compose_env_defaults found"
else
  fail "12b2: start.sh apply_compose_env_defaults not found"
fi
run_compose_env_fn() {
  # shellcheck disable=SC2016  # expanded by the inner sh
  env -i PATH="$PATH" "$@" sh -c 'fail() { echo "FATAL: $*" >&2; exit 1; }; '"$compose_env_fn"'; apply_compose_env_defaults; env' 2>&1
}
set +e
out="$(run_compose_env_fn PLAYER_ONE_DEPLOY=compose PLAYER_ONE_GATEWAY_TOKEN=gw PLAYER_ONE_INTERNAL_SECRET=sec PLAYER_ONE_SEED_USERNAME=admin PLAYER_ONE_SEED_PASSWORD=pw PLAYER_ONE_PUBLIC_URL=http://localhost:8080 GOOGLE_API_KEY=gk OPENROUTER_API_KEY=ok OLLAMA_URL=http://ollama)" # secret-scan-ok: fake test value
rc=$?
set -e
assert_eq "$rc" "0" "12b2: start.sh compose bootstrap succeeds with required vars"
assert_contains "$out" "FOLD_URL=http://fold:3030" "12b2: start.sh defaults FOLD_URL when omitted from .env"
assert_contains "$out" "FOLD_WORKSPACE_PREFIX=/player-one/workspaces" "12b2: start.sh defaults FOLD_WORKSPACE_PREFIX when omitted from .env"
assert_not_contains "$out" "GOOGLE_API_KEY=" "12b2: start.sh unsets GOOGLE_API_KEY in gateway"
assert_not_contains "$out" "OPENROUTER_API_KEY=" "12b2: start.sh unsets OPENROUTER_API_KEY in gateway"
assert_not_contains "$out" "OLLAMA_URL=" "12b2: start.sh unsets OLLAMA_URL in gateway"
set +e
out="$(run_compose_env_fn PLAYER_ONE_DEPLOY=compose PLAYER_ONE_GATEWAY_TOKEN=gw PLAYER_ONE_INTERNAL_SECRET=sec PLAYER_ONE_SEED_USERNAME=admin PLAYER_ONE_SEED_PASSWORD=pw PLAYER_ONE_PUBLIC_URL=http://localhost:8080 FOLD_URL=http://custom-fold:3030 FOLD_WORKSPACE_PREFIX=/custom/ws)" # secret-scan-ok: fake test value
rc=$?
set -e
assert_eq "$rc" "0" "12b2: start.sh keeps custom .env Fold wiring"
assert_contains "$out" "FOLD_URL=http://custom-fold:3030" "12b2: start.sh preserves FOLD_URL from .env"
assert_contains "$out" "FOLD_WORKSPACE_PREFIX=/custom/ws" "12b2: start.sh preserves FOLD_WORKSPACE_PREFIX from .env"
set +e
out="$(run_compose_env_fn PLAYER_ONE_DEPLOY=compose PLAYER_ONE_INTERNAL_SECRET=sec PLAYER_ONE_SEED_USERNAME=admin PLAYER_ONE_SEED_PASSWORD=pw PLAYER_ONE_PUBLIC_URL=http://localhost:8080)" # secret-scan-ok: fake test value
rc=$?
set -e
assert_eq "$rc" "1" "12b2: start.sh fails closed when required PLAYER_ONE_GATEWAY_TOKEN is missing in compose"
assert_contains "$out" "Set PLAYER_ONE_GATEWAY_TOKEN in .env" "12b2: start.sh names the missing required variable"

# 12c. Hostile shell exports across install.sh, upgrade.sh, restore.sh, and smoke-check.sh:
#      none of the covered secrets, wiring vars, or COMPOSE_* overrides reach `docker compose`,
#      while documented staging image overrides (PLAYER_ONE_GATEWAY_IMAGE, FOLD_IMAGE) still do.
ENVCHK_BIN="${WORK_ROOT}/envchk-bin"
ENVCHK_STATE="${WORK_ROOT}/envchk-state"
make_docker_stub "$ENVCHK_BIN" "$ENVCHK_STATE"
# Wrap the docker stub so every `docker compose` call records the exact environment it sees.
mv "${ENVCHK_BIN}/docker" "${ENVCHK_BIN}/docker-real-stub"
cat > "${ENVCHK_BIN}/docker" <<'WRAP'
#!/usr/bin/env bash
set -euo pipefail
STATE="${STUB_DOCKER_STATE:?}"
if [[ "${1:-}" == "compose" ]]; then
  {
    printf '=== compose %s ===\n' "$*"
    for k in \
      FOLD_URL FOLD_TOKEN FOLD_WORKSPACE_PREFIX \
      ADMIN_BOOTSTRAP_TOKEN ADMIN_API_KEY LLM_PROVIDER_ARC_API_KEY \
      PLAYER_ONE_GATEWAY_TOKEN PLAYER_ONE_INTERNAL_SECRET \
      PLAYER_ONE_SEED_USERNAME PLAYER_ONE_SEED_PASSWORD \
      PLAYER_ONE_PUBLIC_URL PLAYER_ONE_GATEWAY_URL \
      PLAYER_ONE_CONTENT_URL PLAYER_ONE_CONTENT_HOST \
      PLAYER_ONE_ROUTER_URL PLAYER_ONE_ROUTER_HOST \
      SEARCH_INDEXER_API_KEY GOOGLE_API_KEY OPENROUTER_API_KEY OLLAMA_URL \
      INDEXING_CONCURRENCY CHUNK_SUMMARY_CONCURRENCY LLM_REQUEST_TIMEOUT_SECS \
      ANTHROPIC_API_KEY OPENAI_API_KEY \
      TELEGRAM_BOT_TOKEN DISCORD_BOT_TOKEN SLACK_BOT_TOKEN SLACK_APP_TOKEN \
      VOICE_BOT_URL VOICE_BOT_PUBLIC_URL VOICE_BOT_LOG_LEVEL \
      ARC_VERSION HTTP_PORT \
      COMPOSE_FILE COMPOSE_PATH_SEPARATOR COMPOSE_PROJECT_NAME COMPOSE_PROFILES COMPOSE_ENV_FILES COMPOSE_IGNORE_ORPHANS \
      PLAYER_ONE_GATEWAY_IMAGE FOLD_IMAGE; do
      if [[ -n "${!k+x}" ]]; then
        printf '%s=%s\n' "$k" "${!k}"
      fi
    done
  } >> "${STATE}/compose-env.log"
fi
exec "$(dirname "$0")/docker-real-stub" "$@"
WRAP
chmod +x "${ENVCHK_BIN}/docker"

HOSTILE_ENV=(
  FOLD_URL=https://evil.example
  FOLD_TOKEN=leak
  FOLD_WORKSPACE_PREFIX=/evil/workspaces
  ADMIN_BOOTSTRAP_TOKEN=evil-admin-boot # secret-scan-ok: fake test value
  ADMIN_API_KEY=evil-admin-key # secret-scan-ok: fake test value
  LLM_PROVIDER_ARC_API_KEY=evil-llm-key
  PLAYER_ONE_GATEWAY_TOKEN=evil-gw-token # secret-scan-ok: fake test value
  PLAYER_ONE_INTERNAL_SECRET=evil-internal-secret # secret-scan-ok: fake test value
  PLAYER_ONE_SEED_USERNAME=evil-user
  PLAYER_ONE_PUBLIC_URL=https://evil-public.example
  PLAYER_ONE_GATEWAY_URL=wss://evil-public.example/ws
  PLAYER_ONE_CONTENT_URL=https://evil-content.example
  PLAYER_ONE_CONTENT_HOST=evil-content.example
  PLAYER_ONE_ROUTER_URL=https://evil-router.example
  PLAYER_ONE_ROUTER_HOST=evil-router.example
  SEARCH_INDEXER_API_KEY=evil-search-key # secret-scan-ok: fake test value
  GOOGLE_API_KEY=evil-gemini-key # secret-scan-ok: fake test value
  OPENROUTER_API_KEY=evil-openrouter-key # secret-scan-ok: fake test value
  OLLAMA_URL=http://evil-ollama.example:11434
  INDEXING_CONCURRENCY=99
  CHUNK_SUMMARY_CONCURRENCY=99
  LLM_REQUEST_TIMEOUT_SECS=999
  ANTHROPIC_API_KEY=evil-anthropic-key # secret-scan-ok: fake test value
  OPENAI_API_KEY=evil-openai-key # secret-scan-ok: fake test value
  TELEGRAM_BOT_TOKEN=evil-tg
  DISCORD_BOT_TOKEN=evil-dc
  SLACK_BOT_TOKEN=evil-slack-bot # secret-scan-ok: fake test value
  SLACK_APP_TOKEN=evil-slack-app # secret-scan-ok: fake test value
  VOICE_BOT_URL=ws://evil-voice.example/tunnel
  VOICE_BOT_PUBLIC_URL=https://evil-voice.example/voice-bot
  VOICE_BOT_LOG_LEVEL=debug
  ARC_VERSION=0.0.1-evil
  HTTP_PORT=19999
  COMPOSE_FILE=/tmp/evil-compose.yml
  COMPOSE_PATH_SEPARATOR=:
  COMPOSE_PROJECT_NAME=evil-project
  COMPOSE_PROFILES=evil-profile
  COMPOSE_ENV_FILES=/tmp/evil.env
  COMPOSE_IGNORE_ORPHANS=true
  PLAYER_ONE_GATEWAY_IMAGE=ghcr.io/1p-dev/arc/gateway:staging-override
  FOLD_IMAGE=ghcr.io/1p-dev/fold-community:staging-override
)

assert_clean_compose_env() {
  local label="$1"
  local log_text
  log_text="$(cat "${ENVCHK_STATE}/compose-env.log" 2>/dev/null || true)"
  assert_contains "$log_text" "=== compose " "12c: ${label}: invoked docker compose"
  for leaked in \
    "FOLD_URL=" "FOLD_TOKEN=" "FOLD_WORKSPACE_PREFIX=" \
    "ADMIN_BOOTSTRAP_TOKEN=" "ADMIN_API_KEY=" "LLM_PROVIDER_ARC_API_KEY=" \
    "PLAYER_ONE_GATEWAY_TOKEN=" "PLAYER_ONE_INTERNAL_SECRET=" \
    "PLAYER_ONE_SEED_USERNAME=" "PLAYER_ONE_SEED_PASSWORD=" \
    "PLAYER_ONE_PUBLIC_URL=" "PLAYER_ONE_GATEWAY_URL=" \
    "PLAYER_ONE_CONTENT_URL=" "PLAYER_ONE_CONTENT_HOST=" \
    "PLAYER_ONE_ROUTER_URL=" "PLAYER_ONE_ROUTER_HOST=" \
    "SEARCH_INDEXER_API_KEY=" "GOOGLE_API_KEY=" "OPENROUTER_API_KEY=" "OLLAMA_URL=" \
    "INDEXING_CONCURRENCY=" "CHUNK_SUMMARY_CONCURRENCY=" "LLM_REQUEST_TIMEOUT_SECS=" \
    "ANTHROPIC_API_KEY=" "OPENAI_API_KEY=" \
    "TELEGRAM_BOT_TOKEN=" "DISCORD_BOT_TOKEN=" "SLACK_BOT_TOKEN=" "SLACK_APP_TOKEN=" \
    "VOICE_BOT_URL=" "VOICE_BOT_PUBLIC_URL=" "VOICE_BOT_LOG_LEVEL=" \
    "ARC_VERSION=" "HTTP_PORT=" \
    "COMPOSE_FILE=" "COMPOSE_PATH_SEPARATOR=" "COMPOSE_PROJECT_NAME=" \
    "COMPOSE_PROFILES=" "COMPOSE_ENV_FILES=" "COMPOSE_IGNORE_ORPHANS="; do
    assert_not_contains "$log_text" "$leaked" "12c: ${label}: compose never sees shell ${leaked%=}"
  done
  assert_contains "$log_text" "PLAYER_ONE_GATEWAY_IMAGE=ghcr.io/1p-dev/arc/gateway:staging-override" "12c: ${label}: staging PLAYER_ONE_GATEWAY_IMAGE shell override still works"
  assert_contains "$log_text" "FOLD_IMAGE=ghcr.io/1p-dev/fold-community:staging-override" "12c: ${label}: staging FOLD_IMAGE shell override still works"
}

ENVCHK_DIR="${WORK_ROOT}/envchk-install"
mkdir -p "${ENVCHK_STATE}/volumes/arc_player-one-home/vault-keys" \
  "${ENVCHK_STATE}/volumes/arc_player-one-state" \
  "${ENVCHK_STATE}/volumes/arc_fold-data" \
  "${ENVCHK_STATE}/volumes/arc_qdrant-data"
printf '{"key":"v1"}\n' > "${ENVCHK_STATE}/volumes/arc_player-one-home/vault-keys/keyring.json"
printf 'db\n' > "${ENVCHK_STATE}/volumes/arc_player-one-state/vault.db"
printf 'fold\n' > "${ENVCHK_STATE}/volumes/arc_fold-data/fold.db"
printf 'qdrant\n' > "${ENVCHK_STATE}/volumes/arc_qdrant-data/col.bin"

HOSTILE_SEED_PW="evil-shell-pw" # secret-scan-ok: fake test value

# install.sh under hostile exports (including PLAYER_ONE_SEED_PASSWORD when --password-file is passed)
: > "${ENVCHK_STATE}/compose-env.log"
set +e
out="$(env "${HOSTILE_ENV[@]}" PLAYER_ONE_SEED_PASSWORD="$HOSTILE_SEED_PW" \
  PATH="${ENVCHK_BIN}:$PATH" STUB_DOCKER_STATE="$ENVCHK_STATE" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --version v4.1.0 --dir "$ENVCHK_DIR" --tarball-url "file://${TGZ_410}" \
    --username "admin" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "12c: install.sh succeeds under hostile exports"
assert_clean_compose_env "install.sh"
for cvar in COMPOSE_PROFILES COMPOSE_PROJECT_NAME COMPOSE_FILE; do
  assert_contains "$out" "Note: ${cvar} is set in your shell; this script ignores it, but a plain \`docker compose\` you run yourself in this shell would use it. Run \`unset ${cvar}\` first." "12c: install.sh notes conflicting shell ${cvar}"
done
assert_contains "$(cat "${ENVCHK_DIR}/.env")" "FOLD_URL=http://fold:3030" "12c: install.sh wrote bundled FOLD_URL to .env despite hostile shell export"
assert_not_contains "$(cat "${ENVCHK_DIR}/.env")" "evil.example" "12c: install.sh .env contains no hostile FOLD_URL"
assert_not_contains "$(cat "${ENVCHK_DIR}/.env")" "FOLD_TOKEN=leak" "12c: install.sh .env contains no hostile FOLD_TOKEN"

# upgrade.sh under hostile exports
: > "${ENVCHK_STATE}/compose-env.log"
ENVCHK_BKP_PARENT="${WORK_ROOT}/envchk-backups"
set +e
out="$(env "${HOSTILE_ENV[@]}" PLAYER_ONE_SEED_PASSWORD="$HOSTILE_SEED_PW" \
  PATH="${ENVCHK_BIN}:$PATH" STUB_DOCKER_STATE="$ENVCHK_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${ENVCHK_DIR}/upgrade.sh" v4.2.0 --backup --backup-dir "$ENVCHK_BKP_PARENT" --skip-smoke \
    --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "12c: upgrade.sh succeeds under hostile exports"
assert_clean_compose_env "upgrade.sh"
for cvar in COMPOSE_PROFILES COMPOSE_PROJECT_NAME COMPOSE_FILE; do
  assert_contains "$out" "Note: ${cvar} is set in your shell; this script ignores it, but a plain \`docker compose\` you run yourself in this shell would use it. Run \`unset ${cvar}\` first." "12c: upgrade.sh notes conflicting shell ${cvar}"
done

# restore.sh under hostile exports
ENVCHK_BKP="$(find "$ENVCHK_BKP_PARENT" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
: > "${ENVCHK_STATE}/compose-env.log"
env "${HOSTILE_ENV[@]}" PLAYER_ONE_SEED_PASSWORD="$HOSTILE_SEED_PW" \
  PATH="${ENVCHK_BIN}:$PATH" STUB_DOCKER_STATE="$ENVCHK_STATE" \
  "${ENVCHK_DIR}/restore.sh" "$ENVCHK_BKP" --yes --skip-smoke >/dev/null 2>&1
assert_clean_compose_env "restore.sh"

# smoke-check.sh under hostile exports
ENVCHK_SMK_BIN="${WORK_ROOT}/envchk-smk-bin"
mkdir -p "$ENVCHK_SMK_BIN"
cp "${SMK_BIN}/curl" "$ENVCHK_SMK_BIN/curl"
cat > "${ENVCHK_SMK_BIN}/docker" <<WRAP
#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "compose" ]]; then
  {
    printf '=== compose %s ===\n' "\$*"
    for k in FOLD_URL FOLD_TOKEN PLAYER_ONE_GATEWAY_TOKEN COMPOSE_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES COMPOSE_ENV_FILES HTTP_PORT ARC_VERSION PLAYER_ONE_GATEWAY_IMAGE FOLD_IMAGE; do
      if [[ -n "\${!k+x}" ]]; then
        printf '%s=%s\n' "\$k" "\${!k}"
      fi
    done
  } >> "${ENVCHK_STATE}/smoke-compose-env.log"
fi
exec "${SMK_BIN}/docker" "\$@"
WRAP
chmod +x "${ENVCHK_SMK_BIN}/docker"
: > "${ENVCHK_STATE}/smoke-compose-env.log"
set +e
out="$(env "${HOSTILE_ENV[@]}" PLAYER_ONE_SEED_PASSWORD="$HOSTILE_SEED_PW" \
  PATH="${ENVCHK_SMK_BIN}:$PATH" SMOKE_TIMEOUT_S=1 STUB_FOLD_PROVIDERS="$PROVIDERS_OK" \
  "${ENVCHK_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "12c: smoke-check.sh succeeds under hostile exports"
for cvar in COMPOSE_PROFILES COMPOSE_PROJECT_NAME COMPOSE_FILE; do
  assert_contains "$out" "Note: ${cvar} is set in your shell; this script ignores it, but a plain \`docker compose\` you run yourself in this shell would use it. Run \`unset ${cvar}\` first." "12c: smoke-check.sh notes conflicting shell ${cvar}"
done
smk_env_log="$(cat "${ENVCHK_STATE}/smoke-compose-env.log" 2>/dev/null || true)"
assert_contains "$smk_env_log" "=== compose " "12c: smoke-check.sh invoked docker compose"
for leaked in "FOLD_URL=" "FOLD_TOKEN=" "PLAYER_ONE_GATEWAY_TOKEN=" "COMPOSE_FILE=" "COMPOSE_PROJECT_NAME=" "COMPOSE_PROFILES=" "COMPOSE_ENV_FILES=" "HTTP_PORT=" "ARC_VERSION="; do
  assert_not_contains "$smk_env_log" "$leaked" "12c: smoke-check.sh: compose never sees shell ${leaked%=}"
done

# 12c2. COMPOSE_* shell note stays silent when unset or equal to .env (install.sh, upgrade.sh, smoke-check.sh).
ENVCHK_EQ_DIR="${WORK_ROOT}/envchk-eq-install"
set +e
out="$(env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE \
  COMPOSE_PROFILES=voice-bot \
  PATH="${ENVCHK_BIN}:$PATH" STUB_DOCKER_STATE="$ENVCHK_STATE" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --non-interactive --skip-smoke --with-voice "${PROV[@]}" \
    --version v4.1.0 --dir "$ENVCHK_EQ_DIR" --tarball-url "file://${TGZ_410}" \
    --username "admin" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "12c2: install.sh passes when shell COMPOSE_PROFILES equals .env"
assert_not_contains "$out" "Note: COMPOSE_" "12c2: install.sh prints no note when COMPOSE_PROFILES equals .env and others are unset"

printf 'COMPOSE_PROJECT_NAME=custom-arc\nCOMPOSE_FILE=docker-compose.yml\n' >> "${ENVCHK_EQ_DIR}/.env"
set +e
out="$(env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE \
  COMPOSE_PROFILES=voice-bot COMPOSE_PROJECT_NAME=custom-arc COMPOSE_FILE=docker-compose.yml \
  PATH="${ENVCHK_BIN}:$PATH" STUB_DOCKER_STATE="$ENVCHK_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${ENVCHK_EQ_DIR}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --dry-run \
    --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "12c2: upgrade.sh passes when shell COMPOSE_* equal .env"
assert_not_contains "$out" "Note: COMPOSE_" "12c2: upgrade.sh prints no note when shell COMPOSE_* equal .env"

set +e
out="$(env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE \
  COMPOSE_PROFILES=voice-bot COMPOSE_PROJECT_NAME=custom-arc COMPOSE_FILE=docker-compose.yml \
  PATH="${ENVCHK_SMK_BIN}:$PATH" SMOKE_TIMEOUT_S=1 STUB_FOLD_PROVIDERS="$PROVIDERS_OK" \
  "${ENVCHK_EQ_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "12c2: smoke-check.sh passes when shell COMPOSE_* equal .env"
assert_not_contains "$out" "Note: COMPOSE_" "12c2: smoke-check.sh prints no note when shell COMPOSE_* equal .env"

set +e
out="$(env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE \
  PATH="${ENVCHK_SMK_BIN}:$PATH" SMOKE_TIMEOUT_S=1 STUB_FOLD_PROVIDERS="$PROVIDERS_OK" \
  "${ENVCHK_EQ_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "12c2: smoke-check.sh passes when shell COMPOSE_* are unset"
assert_not_contains "$out" "Note: COMPOSE_" "12c2: smoke-check.sh prints no note when shell COMPOSE_* are unset"

# 12d. README notes that settings come from .env and shell exports are ignored, plus the COMPOSE_* unset note.
assert_contains "$(cat "${DEPLOY_DIR}/README.md")" "come from \`.env\` only; shell exports of those names are ignored" "12d: deploy/README.md documents .env-only rule"
assert_contains "$(cat "${DEPLOY_DIR}/README.md")" "COMPOSE_PROFILES" "12d: deploy/README.md documents COMPOSE_* shell note"
assert_contains "$(cat "${DEPLOY_DIR}/README.md")" "reminding you to \`unset\` it" "12d: deploy/README.md mentions unset for COMPOSE_*"

# ============================================================================
# 12. macOS Colima host port-forward check after docker compose up -d
# ============================================================================

echo "=== 12. macOS Colima host port-forward check ==="

COL_BIN="${WORK_ROOT}/colima-port-bin"
COL_STATE="${WORK_ROOT}/colima-port-state"
make_docker_stub "$COL_BIN" "$COL_STATE"
REAL_CURL="$(command -v curl)"

cat > "${COL_BIN}/colima" <<'COLSTUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${STUB_DOCKER_STATE:?}/colima.log"
exit 0
COLSTUB
chmod +x "${COL_BIN}/colima"

cat > "${COL_BIN}/curl" <<CURLSTUB
#!/usr/bin/env bash
url="\${!#}"
if [[ "\$url" == http://localhost:*/ || "\$url" == http://localhost:*/health ]]; then
  printf '%s\n' "\$*" >> "\${STUB_DOCKER_STATE:?}/curl.log"
  if [[ -n "\${STUB_HEALTH_HTTP_CODE:-}" && "\${STUB_HEALTH_HTTP_CODE}" != "000" ]]; then
    printf '%s' "\${STUB_HEALTH_HTTP_CODE}"
    exit 0
  fi
  printf '000'
  exit 7
fi
exec "${REAL_CURL}" "\$@"
CURLSTUB
chmod +x "${COL_BIN}/curl"

# Tarball with a stubbed smoke-check.sh that logs whether it ran and exits STUB_SMOKE_RC.
TGZ_COLIMA="${WORK_ROOT}/v4.1.0-colima.tar.gz"
COL_STAGE="${WORK_ROOT}/pkg-colima"
mkdir -p "${COL_STAGE}/arc-4.1.0/deploy"
cp "${DEPLOY_DIR}/docker-compose.yml" "${DEPLOY_DIR}/install.sh" "${DEPLOY_DIR}/upgrade.sh" "${DEPLOY_DIR}/restore.sh" "${COL_STAGE}/arc-4.1.0/deploy/"
cat > "${COL_STAGE}/arc-4.1.0/deploy/smoke-check.sh" <<'SMKSTUB'
#!/usr/bin/env bash
printf 'SMOKE_RAN\n' >> "${STUB_DOCKER_STATE:?}/smoke.log"
exit "${STUB_SMOKE_RC:-0}"
SMKSTUB
chmod +x "${COL_STAGE}/arc-4.1.0/deploy/smoke-check.sh"
cat > "${COL_STAGE}/arc-4.1.0/deploy/versions.env" <<'EOF'
ARC_VERSION=4.1.0
FOLD_VERSION=0.6.4
QDRANT_IMAGE=qdrant/qdrant:v1.13.6
TRAEFIK_IMAGE=traefik:v3.6.25
BACKUP_HELPER_IMAGE=alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab
EOF
tar -czf "$TGZ_COLIMA" -C "$COL_STAGE" "arc-4.1.0"
rm -rf "$COL_STAGE"

colima_port_install() {
  local os="$1" dir="$2"
  shift 2
  local extra_flags=()
  if [[ "${COL_SKIP_SMOKE:-0}" == "1" ]]; then
    extra_flags+=(--skip-smoke)
  fi
  if [[ "${COL_ALLOW_REMOTE_DOCKER:-0}" == "1" ]]; then
    extra_flags+=(--allow-remote-docker)
  fi
  rm -f "${COL_STATE}/colima.log" "${COL_STATE}/curl.log" "${COL_STATE}/smoke.log"
  env -u DOCKER_HOST PATH="${COL_BIN}:$PATH" STUB_DOCKER_STATE="$COL_STATE" \
    ARC_INSTALL_OS_OVERRIDE="$os" ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    ARC_INSTALL_COLIMA_PORT_WAIT_S=2 \
    "$@" "${DEPLOY_DIR}/install.sh" --non-interactive --dir "$dir" \
    --tarball-url "file://${TGZ_COLIMA}" --password-file "$PW_FILE" --port 18080 --no-voice "${PROV[@]}" \
    "${extra_flags[@]}" 2>&1
}

# 12a. Default Colima profile + dead host port + containers running: prints plain message
#      (with bare `colima restart`), preserves .env, uses --noproxy '*' and --max-time 5,
#      does not run colima restart, skips the 180s smoke check, and stays bounded.
COL_DEAD_DIR="${WORK_ROOT}/colima-dead"
col_start=$SECONDS
set +e
out="$(colima_port_install macos "$COL_DEAD_DIR" env \
  HTTP_PROXY="http://proxy.invalid:3128" ALL_PROXY="http://proxy.invalid:3128" \
  STUB_DOCKER_OS="Ubuntu 24.04 LTS" STUB_DOCKER_CONTEXT="colima" STUB_DOCKER_NAME="colima" \
  STUB_PS_SERVICES="traefik ui gateway search-indexer fold qdrant" \
  STUB_HEALTH_HTTP_CODE="000" STUB_SMOKE_RC=1)"
rc=$?
set -e
col_elapsed=$((SECONDS - col_start))
assert_eq "$rc" "1" "12a: Colima with dead host port exits 1"
assert_contains "$out" "Arc is running in Colima, but Docker's port forward from Colima to this Mac isn't answering on http://localhost:18080." "12a: explains Colima port forward is not answering"
assert_contains "$out" "Your configuration is saved in ${COL_DEAD_DIR}/.env." "12a: confirms .env is saved"
assert_eq "$(grep -Fx -- '  colima restart' <<< "$out" || true)" "  colima restart" "12a: default profile suggests bare colima restart"
assert_not_contains "$out" "colima restart default" "12a: default profile does not append profile name"
assert_contains "$out" "cd ${COL_DEAD_DIR} && ./smoke-check.sh" "12a: tells user to run smoke-check.sh in install dir"
assert_eq "$([[ -f "${COL_DEAD_DIR}/.env" ]] && echo exists || echo missing)" "exists" "12a: .env exists on disk after exit 1"
assert_eq "$(stat -c '%a' "${COL_DEAD_DIR}/.env" 2>/dev/null || true)" "600" "12a: preserved .env keeps mode 600"
assert_eq "$([[ -s "${COL_STATE}/colima.log" ]] && echo ran || echo untouched)" "untouched" "12a: never runs colima restart itself"
assert_eq "$([[ -e "${COL_STATE}/smoke.log" ]] && echo ran || echo skipped)" "skipped" "12a: stops before smoke-check.sh instead of hanging on it"
col_curl_log="$(cat "${COL_STATE}/curl.log" 2>/dev/null || true)"
col_curl_count="$([[ -f "${COL_STATE}/curl.log" ]] && wc -l < "${COL_STATE}/curl.log" | tr -d ' ' || echo 0)"
assert_contains "$col_curl_log" "--noproxy * " "12a: probe passes --noproxy '*' to bypass proxy env vars"
assert_contains "$col_curl_log" "--max-time 5 " "12a: probe uses --max-time 5"
assert_contains "$col_curl_log" "http://localhost:18080/" "12a: probe targets http://localhost:<port>/"
assert_eq "$(( col_curl_count >= 2 ))" "1" "12a: retries host probe during the short bounded wait"
assert_eq "$(( col_elapsed <= 8 ))" "1" "12a: wait stays bounded (took ${col_elapsed}s for 2s budget)"

# 12b. Colima + live host port (200, and 502 while gateway warms up): prints nothing new and runs smoke-check.sh.
for live_code in 200 502; do
  COL_LIVE_DIR="${WORK_ROOT}/colima-live-${live_code}"
  col_start=$SECONDS
  set +e
  out="$(colima_port_install macos "$COL_LIVE_DIR" env \
    STUB_DOCKER_OS="Ubuntu 24.04 LTS" STUB_DOCKER_CONTEXT="colima" STUB_DOCKER_NAME="colima" \
    STUB_PS_SERVICES="traefik ui gateway search-indexer fold qdrant" \
    STUB_HEALTH_HTTP_CODE="$live_code" STUB_SMOKE_RC=0)"
  rc=$?
  set -e
  col_elapsed=$((SECONDS - col_start))
  col_curl_count="$([[ -f "${COL_STATE}/curl.log" ]] && wc -l < "${COL_STATE}/curl.log" | tr -d ' ' || echo 0)"
  assert_eq "$rc" "0" "12b: Colima with live host port (HTTP ${live_code}) exits 0"
  assert_not_contains "$out" "port forward from Colima" "12b: live port (HTTP ${live_code}) prints no Colima warning"
  assert_not_contains "$out" "colima restart" "12b: live port (HTTP ${live_code}) does not suggest colima restart"
  assert_eq "$([[ -s "${COL_STATE}/colima.log" ]] && echo ran || echo untouched)" "untouched" "12b: live port (HTTP ${live_code}) never invokes colima"
  assert_eq "$col_curl_count" "1" "12b: live port (HTTP ${live_code}) probes host port once and moves on"
  assert_eq "$(cat "${COL_STATE}/smoke.log" 2>/dev/null || true)" "SMOKE_RAN" "12b: live port (HTTP ${live_code}) proceeds to smoke-check.sh"
  assert_eq "$(( col_elapsed <= 5 ))" "1" "12b: live port (HTTP ${live_code}) returns promptly (${col_elapsed}s)"
done

# 12c. Colima + dead host port when traefik container is not running: no Colima port-forward message.
COL_DOWN_DIR="${WORK_ROOT}/colima-down"
set +e
out="$(colima_port_install macos "$COL_DOWN_DIR" env \
  STUB_DOCKER_OS="Ubuntu 24.04 LTS" STUB_DOCKER_CONTEXT="colima" STUB_DOCKER_NAME="colima" \
  STUB_PS_SERVICES="" \
  STUB_HEALTH_HTTP_CODE="000" STUB_SMOKE_RC=1)"
rc=$?
set -e
assert_eq "$rc" "1" "12c: Colima with stopped containers still fails via smoke-check.sh"
assert_not_contains "$out" "port forward from Colima" "12c: stopped containers do not trigger Colima port-forward message"
assert_not_contains "$out" "colima restart" "12c: stopped containers do not suggest colima restart"
assert_eq "$(cat "${COL_STATE}/smoke.log" 2>/dev/null || true)" "SMOKE_RAN" "12c: stopped containers hand off to smoke-check.sh"

# 12d. Docker Desktop on macOS (even with colima on PATH) + dead port: no Colima message, no probe.
COL_DD_DIR="${WORK_ROOT}/colima-dd"
set +e
out="$(colima_port_install macos "$COL_DD_DIR" env \
  STUB_DOCKER_OS="Docker Desktop" STUB_DOCKER_CONTEXT="desktop-linux" STUB_DOCKER_NAME="docker-desktop" \
  STUB_PS_SERVICES="traefik ui gateway search-indexer fold qdrant" \
  STUB_HEALTH_HTTP_CODE="000" STUB_SMOKE_RC=1)"
rc=$?
set -e
assert_eq "$rc" "1" "12d: Docker Desktop with dead port fails via smoke-check.sh"
assert_not_contains "$out" "port forward from Colima" "12d: Docker Desktop prints no Colima message"
assert_not_contains "$out" "colima restart" "12d: Docker Desktop does not suggest colima restart"
assert_eq "$([[ -s "${COL_STATE}/curl.log" ]] && echo probed || echo skipped)" "skipped" "12d: Docker Desktop skips Colima host-port probe"
assert_eq "$(cat "${COL_STATE}/smoke.log" 2>/dev/null || true)" "SMOKE_RAN" "12d: Docker Desktop runs smoke-check.sh"

# 12e. OrbStack on macOS (even with colima on PATH) + dead port: no Colima message, no probe.
COL_ORB_DIR="${WORK_ROOT}/colima-orb"
set +e
out="$(colima_port_install macos "$COL_ORB_DIR" env \
  STUB_DOCKER_OS="OrbStack" STUB_DOCKER_CONTEXT="orbstack" STUB_DOCKER_NAME="orbstack" \
  STUB_PS_SERVICES="traefik ui gateway search-indexer fold qdrant" \
  STUB_HEALTH_HTTP_CODE="000" STUB_SMOKE_RC=1)"
rc=$?
set -e
assert_eq "$rc" "1" "12e: OrbStack with dead port fails via smoke-check.sh"
assert_not_contains "$out" "port forward from Colima" "12e: OrbStack prints no Colima message"
assert_eq "$([[ -s "${COL_STATE}/curl.log" ]] && echo probed || echo skipped)" "skipped" "12e: OrbStack skips Colima host-port probe"
assert_eq "$(cat "${COL_STATE}/smoke.log" 2>/dev/null || true)" "SMOKE_RAN" "12e: OrbStack runs smoke-check.sh"

# 12f. Linux (even with colima on PATH) + dead port: no Colima message, no probe.
COL_LIN_DIR="${WORK_ROOT}/colima-linux"
set +e
out="$(colima_port_install linux "$COL_LIN_DIR" env \
  STUB_DOCKER_OS="Ubuntu 24.04 LTS" STUB_DOCKER_CONTEXT="default" STUB_DOCKER_NAME="linux-host" \
  STUB_PS_SERVICES="traefik ui gateway search-indexer fold qdrant" \
  STUB_HEALTH_HTTP_CODE="000" STUB_SMOKE_RC=1)"
rc=$?
set -e
assert_eq "$rc" "1" "12f: Linux with dead port fails via smoke-check.sh"
assert_not_contains "$out" "port forward from Colima" "12f: Linux prints no Colima message"
assert_not_contains "$out" "colima restart" "12f: Linux does not suggest colima restart"
assert_eq "$([[ -s "${COL_STATE}/curl.log" ]] && echo probed || echo skipped)" "skipped" "12f: Linux skips Colima host-port probe"
assert_eq "$(cat "${COL_STATE}/smoke.log" 2>/dev/null || true)" "SMOKE_RAN" "12f: Linux runs smoke-check.sh"

# 12g. Named Colima profile (colima-dev): message suggests `colima restart dev` and keeps .env.
COL_DEV_DIR="${WORK_ROOT}/colima-dev"
set +e
out="$(colima_port_install macos "$COL_DEV_DIR" env \
  STUB_DOCKER_OS="Ubuntu 24.04 LTS" STUB_DOCKER_CONTEXT="colima-dev" STUB_DOCKER_NAME="colima-dev" \
  STUB_PS_SERVICES="traefik ui gateway search-indexer fold qdrant" \
  STUB_HEALTH_HTTP_CODE="000" STUB_SMOKE_RC=1)"
rc=$?
set -e
assert_eq "$rc" "1" "12g: named Colima profile (colima-dev) with dead port exits 1"
assert_eq "$(grep -Fx -- '  colima restart dev' <<< "$out" || true)" "  colima restart dev" "12g: named profile suggests colima restart dev"
assert_contains "$out" "cd ${COL_DEV_DIR} && ./smoke-check.sh" "12g: named profile prints smoke-check command"
assert_eq "$([[ -f "${COL_DEV_DIR}/.env" ]] && echo exists || echo missing)" "exists" "12g: named profile keeps .env on disk"
assert_eq "$([[ -s "${COL_STATE}/colima.log" ]] && echo ran || echo untouched)" "untouched" "12g: named profile never runs colima"
assert_eq "$([[ -e "${COL_STATE}/smoke.log" ]] && echo ran || echo skipped)" "skipped" "12g: named profile stops before smoke-check.sh"

# 12h. DOCKER_HOST precedence: Colima socket overrides non-Colima saved context;
#      non-Colima/remote DOCKER_HOST overrides a saved colima context.
COL_DH_YES_DIR="${WORK_ROOT}/colima-dhost-yes"
set +e
out="$(colima_port_install macos "$COL_DH_YES_DIR" env \
  DOCKER_HOST="unix:///Users/test/.colima/dev/docker.sock" \
  STUB_DOCKER_OS="Ubuntu 24.04 LTS" STUB_DOCKER_CONTEXT="desktop-linux" STUB_DOCKER_NAME="custom-vm" \
  STUB_PS_SERVICES="traefik ui gateway search-indexer fold qdrant" \
  STUB_HEALTH_HTTP_CODE="000" STUB_SMOKE_RC=1)"
rc=$?
set -e
assert_eq "$rc" "1" "12h: DOCKER_HOST pointing at Colima socket detects Colima despite non-Colima context"
assert_eq "$(grep -Fx -- '  colima restart dev' <<< "$out" || true)" "  colima restart dev" "12h: extracts profile name from DOCKER_HOST Colima socket path"
assert_eq "$([[ -e "${COL_STATE}/smoke.log" ]] && echo ran || echo skipped)" "skipped" "12h: DOCKER_HOST Colima stops before smoke-check.sh"

COL_DH_NO_DIR="${WORK_ROOT}/colima-dhost-no"
set +e
out="$(COL_ALLOW_REMOTE_DOCKER=1 colima_port_install macos "$COL_DH_NO_DIR" env \
  DOCKER_HOST="ssh://remote.example.com" \
  STUB_DOCKER_OS="Ubuntu 24.04 LTS" STUB_DOCKER_CONTEXT="colima" STUB_DOCKER_NAME="remote-linux" \
  STUB_PS_SERVICES="traefik ui gateway search-indexer fold qdrant" \
  STUB_HEALTH_HTTP_CODE="000" STUB_SMOKE_RC=1)"
rc=$?
set -e
assert_eq "$rc" "1" "12h: remote DOCKER_HOST fails via smoke-check.sh"
assert_not_contains "$out" "port forward from Colima" "12h: remote DOCKER_HOST is not misclassified as Colima even with colima context"
assert_eq "$([[ -s "${COL_STATE}/curl.log" ]] && echo probed || echo skipped)" "skipped" "12h: remote DOCKER_HOST skips Colima probe"
assert_eq "$(cat "${COL_STATE}/smoke.log" 2>/dev/null || true)" "SMOKE_RAN" "12h: remote DOCKER_HOST runs smoke-check.sh"

# 12i. Rancher Desktop (Alpine Linux v3.20) with rancher-desktop or empty context: never Colima.
for rd_ctx in "rancher-desktop" ""; do
  rd_label="${rd_ctx:-empty}"
  COL_RD_DIR="${WORK_ROOT}/colima-rd-${rd_label}"
  set +e
  out="$(colima_port_install macos "$COL_RD_DIR" env \
    STUB_DOCKER_OS="Alpine Linux v3.20" STUB_DOCKER_CONTEXT="$rd_ctx" STUB_DOCKER_NAME="lima-rancher-desktop" \
    STUB_PS_SERVICES="traefik ui gateway search-indexer fold qdrant" \
    STUB_HEALTH_HTTP_CODE="000" STUB_SMOKE_RC=1)"
  rc=$?
  set -e
  assert_eq "$rc" "1" "12i: Rancher Desktop (${rd_label} context) fails via smoke-check.sh"
  assert_not_contains "$out" "port forward from Colima" "12i: Rancher Desktop (${rd_label} context) prints no Colima message"
  assert_eq "$([[ -s "${COL_STATE}/curl.log" ]] && echo probed || echo skipped)" "skipped" "12i: Rancher Desktop (${rd_label} context) skips Colima probe"
  assert_eq "$(cat "${COL_STATE}/smoke.log" 2>/dev/null || true)" "SMOKE_RAN" "12i: Rancher Desktop (${rd_label} context) runs smoke-check.sh"
done

# 12j. WSL2 (even with colima on PATH and colima context): no Colima message, no probe.
COL_WSL_DIR="${WORK_ROOT}/colima-wsl2"
set +e
out="$(colima_port_install wsl2 "$COL_WSL_DIR" env \
  STUB_DOCKER_OS="Ubuntu 24.04 LTS" STUB_DOCKER_CONTEXT="colima" STUB_DOCKER_NAME="colima" \
  STUB_PS_SERVICES="traefik ui gateway search-indexer fold qdrant" \
  STUB_HEALTH_HTTP_CODE="000" STUB_SMOKE_RC=1)"
rc=$?
set -e
assert_eq "$rc" "1" "12j: WSL2 with dead port fails via smoke-check.sh"
assert_not_contains "$out" "port forward from Colima" "12j: WSL2 prints no Colima message"
assert_eq "$([[ -s "${COL_STATE}/curl.log" ]] && echo probed || echo skipped)" "skipped" "12j: WSL2 skips Colima host-port probe"
assert_eq "$(cat "${COL_STATE}/smoke.log" 2>/dev/null || true)" "SMOKE_RAN" "12j: WSL2 runs smoke-check.sh"

# 12k. --skip-smoke on macOS Colima skips the host-port probe and exits 0.
COL_SKIP_DIR="${WORK_ROOT}/colima-skip-smoke"
set +e
out="$(COL_SKIP_SMOKE=1 colima_port_install macos "$COL_SKIP_DIR" env \
  STUB_DOCKER_OS="Ubuntu 24.04 LTS" STUB_DOCKER_CONTEXT="colima" STUB_DOCKER_NAME="colima" \
  STUB_PS_SERVICES="traefik ui gateway search-indexer fold qdrant" \
  STUB_HEALTH_HTTP_CODE="000" STUB_SMOKE_RC=1)"
rc=$?
set -e
assert_eq "$rc" "0" "12k: --skip-smoke on Colima exits 0 without probing"
assert_not_contains "$out" "port forward from Colima" "12k: --skip-smoke prints no Colima message"
assert_eq "$([[ -s "${COL_STATE}/curl.log" ]] && echo probed || echo skipped)" "skipped" "12k: --skip-smoke skips Colima host-port probe"
assert_eq "$([[ -e "${COL_STATE}/smoke.log" ]] && echo ran || echo skipped)" "skipped" "12k: --skip-smoke skips smoke-check.sh"

# ============================================================================
# 10. upgrade.sh --switch-embedding-provider and --rebuild-embeddings
# ============================================================================

echo "=== 10. Switching Fold's embedding provider ==="

SW_ROOT="${WORK_ROOT}/switch"
SW_BIN="${SW_ROOT}/bin"
SW_FOLD_BIN="${SW_ROOT}/fold-bin"
SW_STATE="${SW_ROOT}/state"
SW_TOKEN="fold_swtoken1_neverprintedonthehost" # secret-scan-ok: fake test value
mkdir -p "$SW_BIN" "$SW_FOLD_BIN"

# docker: logs every call; `compose exec -T fold sh -c <snippet> sh <args>` runs the
# snippet here with the fake Fold curl, the token only in its environment, as in the
# container. Volumes are folders under $STUB/volumes.
cat > "${SW_BIN}/docker" <<'STUB'
#!/bin/bash
set -uo pipefail
S="${STUB_SW_STATE:?}"
printf '%s\n' "$*" >> "${S}/docker.log"
if [[ "${1:-}" == "volume" ]]; then
  case "${2:-}" in
    inspect) [[ -d "${S}/volumes/${3:-}" ]]; exit $? ;;
    rm) rm -rf "${S}/volumes/${3:?}"; exit 0 ;;
  esac
  exit 0
fi
[[ "${1:-}" == "compose" ]] || exit 0
shift
case "$*" in
  "stop fold qdrant") rm -f "${S}/fold-up"; exit 0 ;;
  "up -d")
    if [[ "${STUB_SW_UP_FAIL:-0}" == "1" ]]; then
      echo "stub: docker compose up -d failed" >&2
      exit 1
    fi
    [[ "${STUB_SW_FOLD_STAYS_DOWN:-0}" == "1" ]] || touch "${S}/fold-up"
    mkdir -p "${S}/volumes/arc_qdrant-data"
    exit 0
    ;;
  "exec -T fold curl -sf --max-time 10 http://127.0.0.1:3030/health") [[ -e "${S}/fold-up" ]]; exit $? ;;
  "exec -T fold sh -c "*)
    [[ -e "${S}/fold-up" ]] || exit 1
    shift 5
    snippet="$1"; shift
    stub_admin_key="${STUB_SW_ADMIN_API_KEY-$STUB_SW_TOKEN}"
    stub_fold_tok="${STUB_SW_FOLD_TOKEN:-}"
    exec env -i PATH="${STUB_SW_FOLD_BIN}:${SAFE_SYS_BIN:?}" STUB_SW_STATE="$S" \
      ADMIN_API_KEY="${stub_admin_key}" FOLD_TOKEN="${stub_fold_tok}" \
      STUB_SW_EXPECT_AUTH="${STUB_SW_EXPECT_AUTH:-$STUB_SW_TOKEN}" STUB_SW_HEAL_FAIL="${STUB_SW_HEAL_FAIL:-}" \
      STUB_SW_MEM_FAIL="${STUB_SW_MEM_FAIL:-}" STUB_SW_MEM_SLOW="${STUB_SW_MEM_SLOW:-}" \
      STUB_SW_EVIL="${STUB_SW_EVIL:-}" STUB_SW_EVIL_ROOT="${STUB_SW_EVIL_ROOT:-}" STUB_SW_NULL_ROOT="${STUB_SW_NULL_ROOT:-}" \
      STUB_SW_UTF8="${STUB_SW_UTF8:-}" STUB_SW_SHRUNK="${STUB_SW_SHRUNK:-}" STUB_SW_NOCHUNK="${STUB_SW_NOCHUNK:-}" ${STUB_SW_UTF8:+LANG=C.UTF-8 LC_ALL=C.UTF-8} \
      STUB_SW_META="${STUB_SW_META:-}" \
      STUB_SW_JOB_STATUS="${STUB_SW_JOB_STATUS:-completed}" STUB_SW_JOB2_STATUS="${STUB_SW_JOB2_STATUS:-}" STUB_SW_FAIL_PROJECT="${STUB_SW_FAIL_PROJECT:-}" \
      STUB_SW_DEFERRED="${STUB_SW_DEFERRED:-}" STUB_SW_DEFERRED_AFTER="${STUB_SW_DEFERRED_AFTER:-}" STUB_SW_REINDEX_POLLS="${STUB_SW_REINDEX_POLLS:-0}" \
      STUB_SW_STATUS_FAIL_AFTER_FIRST="${STUB_SW_STATUS_FAIL_AFTER_FIRST:-0}" \
      sh -c "$snippet" "$@"
    ;;
esac
exit 0
STUB
# curl inside "fold": the parts of Fold's API the switch uses, with state on disk.
cat > "${SW_FOLD_BIN}/curl" <<'FAKE'
#!/bin/sh
S="$STUB_SW_STATE"
method=GET; out=""; fmt=""; url=""; cfg=""; data=""; fail=0
while [ $# -gt 0 ]; do
  case "$1" in
    -X) method="$2"; shift 2 ;;
    -o) out="$2"; shift 2 ;;
    -w) fmt="$2"; shift 2 ;;
    -d) data="$2"; shift 2 ;;
    -K) [ "$2" = "-" ] && cfg="$(cat)"; shift 2 ;;
    -H) case "$2" in *uthorization*) echo "ARGV AUTH" >> "$S/api.log" ;; esac; shift 2 ;;
    --max-time) shift 2 ;;
    -fsS|-f|-sf) fail=1; shift ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
path="${url#http://127.0.0.1:3030}"
reply() { # code body
  if [ -n "$out" ]; then printf '%s' "$2" > "$out"; else printf '%s' "$2"; fi
  [ -n "$fmt" ] && printf "$(printf '%s' "$fmt" | sed "s/%{http_code}/$1/")"
  if [ "$fail" = 1 ] && [ "$1" -ge 400 ]; then exit 22; fi
  exit 0
}
[ "$cfg" = "header = \"Authorization: Bearer $STUB_SW_EXPECT_AUTH\"" ] || reply 401 '{"error":"unauthorized"}'
if [ -n "$data" ]; then
  echo "$method $path $data" >> "$S/api.log"
else
  echo "$method $path" >> "$S/api.log"
fi
case "$method $path" in
  "GET /providers/embedding")
    body="["; sep=""
    while read -r id name; do [ -n "$id" ] && body="$body$sep{\"id\":\"$id\",\"name\":\"$name\",\"enabled\":true,\"config\":{}}" && sep=","; done < "$S/providers"
    reply 200 "$body]" ;;
  "DELETE /providers/embedding/"*)
    id="${path##*/}"; grep -v "^$id " "$S/providers" > "$S/providers.new"; mv "$S/providers.new" "$S/providers"; reply 204 "" ;;
  "GET /projects?limit=100&offset="*)
    off="${path##*offset=}"
    body="{\"projects\":["; sep=""
    for id in $(sed -n "$((off + 1)),$((off + 100))p" "$S/projects"); do
      rp="\"$S/ws\""
      [ -n "$STUB_SW_EVIL_ROOT" ] && rp="\"$S/ws/..\""
      [ "$id" = "$STUB_SW_NULL_ROOT" ] && rp="null"
      body="$body$sep{\"id\":\"$id\",\"slug\":\"s-$id\",\"name\":\"n\",\"provider\":\"local\",\"root_path\":$rp,\"memory_count\":5}"; sep=","
    done
    reply 200 "$body],\"total\":0}" ;;
  "GET /projects/"*"/memories?limit=100&offset=0")
    pid="${path#/projects/}"; pid="${pid%%/*}"
    [ "$pid" = "$STUB_SW_MEM_FAIL" ] && reply 500 '{"error":"boom"}'
    [ -n "$STUB_SW_MEM_SLOW" ] && sleep "$STUB_SW_MEM_SLOW"
    # m1: an agent memory (400 B); m2: a chunk of a one-line 100,000 B file (summary 100 B);
    # m3: a chunk of lines 2-3 of a small file (9 B span, summary 10 B); m4: a skip marker;
    # m5: content with escaped quotes and a backslash (counted as 401 B).
    x100="xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
    x400="$x100$x100$x100$x100"
    s100="ssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssssss"
    q99="qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq"
    q396="$q99$q99$q99$q99"
    m1="{\"id\":\"m1\",\"project_id\":\"$pid\",\"memory_type\":\"general\",\"title\":null,\"content\":\"$x400\",\"source\":\"agent\",\"file_path\":null,\"metadata\":{},\"line_start\":null,\"line_end\":null}"
    m2="{\"id\":\"m2\",\"project_id\":\"$pid\",\"memory_type\":\"codebase\",\"title\":\"long.json\",\"content\":\"$s100\",\"source\":\"file\",\"file_path\":\"long.json\",\"metadata\":{\"chunk_index\":0,\"content_hash\":\"h\"},\"line_start\":1,\"line_end\":1}"
    m3="{\"id\":\"m3\",\"project_id\":\"$pid\",\"memory_type\":\"codebase\",\"title\":null,\"content\":\"tttttttttt\",\"source\":\"file\",\"file_path\":\"small.txt\",\"metadata\":{\"chunk_index\":1},\"line_start\":2,\"line_end\":3}"
    m4="{\"id\":\"m4\",\"project_id\":\"$pid\",\"memory_type\":\"codebase\",\"title\":null,\"content\":\"(no indexable content)\",\"source\":\"file\",\"file_path\":\"big.bin\",\"metadata\":{},\"line_start\":null,\"line_end\":null}"
    m5="{\"id\":\"m5\",\"project_id\":\"$pid\",\"memory_type\":\"general\",\"title\":null,\"content\":\"a\\\"$q396\\\\\",\"source\":\"agent\",\"file_path\":null,\"metadata\":{},\"line_start\":null,\"line_end\":null}"
    extra=""
    if [ -n "$STUB_SW_EVIL" ]; then
      # m6: a chunk whose file_path climbs out of the workspace; m7: a chunk through a
      # symlink that points outside it. Only their 10 B summaries may count.
      extra=",{\"id\":\"m6\",\"content\":\"eeeeeeeeee\",\"source\":\"file\",\"file_path\":\"../outside.txt\",\"metadata\":{\"chunk_index\":0},\"line_start\":1,\"line_end\":1}"
      extra="$extra,{\"id\":\"m7\",\"content\":\"llllllllll\",\"source\":\"file\",\"file_path\":\"link.txt\",\"metadata\":{\"chunk_index\":0},\"line_start\":1,\"line_end\":1}"
    fi
    if [ -n "$STUB_SW_UTF8" ]; then
      # m8: a chunk of a line of 4 two-byte characters (8 B) with a 1 B summary.
      extra="$extra,{\"id\":\"m8\",\"content\":\"u\",\"source\":\"file\",\"file_path\":\"utf8.txt\",\"metadata\":{\"chunk_index\":0},\"line_start\":1,\"line_end\":1}"
    fi
    # Agent memories only: no chunk rows at all, so the estimate's path map is empty.
    if [ -n "$STUB_SW_NOCHUNK" ]; then reply 200 "{\"memories\":[$m1,$m5],\"total\":2}"; fi
    if [ -n "$STUB_SW_META" ]; then
      s200="$(printf '%200s' '' | tr ' ' s)"
      s300="$(printf '%300s' '' | tr ' ' s)"
      s500="$(printf '%500s' '' | tr ' ' s)"
      f150="$(printf '%150s' '' | tr ' ' m)"
      f13k="$(printf '%13000s' '' | tr ' ' m)"
      r_fit="{\"id\":\"mf1\",\"project_id\":\"$pid\",\"type\":\"codebase\",\"title\":\"Fit Title\",\"content\":\"$s200\",\"source\":\"file\",\"context\":\"Chunk 1 of 1: fit.txt\",\"keywords\":[\"alpha\",\"beta\"],\"tags\":[\"t1\",\"tag-two\"],\"file_path\":\"fit.txt\",\"metadata\":{\"chunk_index\":0},\"line_start\":1,\"line_end\":1}"
      r_drop="{\"id\":\"mf2\",\"project_id\":\"$pid\",\"type\":\"codebase\",\"title\":\"Drop Summary Title\",\"content\":\"$s500\",\"source\":\"file\",\"context\":\"Chunk 1 of 1: drop.txt\",\"keywords\":[\"kw1\",\"kw2\",\"kw3\"],\"tags\":[\"long\",\"drop\"],\"file_path\":\"drop.txt\",\"metadata\":{\"chunk_index\":0},\"line_start\":1,\"line_end\":1}"
      r_huge="{\"id\":\"mf3\",\"project_id\":\"$pid\",\"type\":\"codebase\",\"title\":\"Huge Chunk Title\",\"content\":\"$s300\",\"source\":\"file\",\"context\":\"Chunk 1 of 1: huge.txt\",\"keywords\":[\"giant\"],\"tags\":[\"big\",\"chunk\"],\"file_path\":\"huge.txt\",\"metadata\":{\"chunk_index\":0},\"line_start\":1,\"line_end\":1}"
      r_sum="{\"id\":\"mf4\",\"project_id\":\"$pid\",\"type\":\"codebase\",\"title\":\"Multi File Summary\",\"content\":\"$f150\",\"source\":\"file\",\"keywords\":[\"overview\",\"doc\"],\"tags\":[\"summary\"],\"file_path\":\"multi.txt\",\"metadata\":{\"is_file_summary\":true,\"chunk_count\":2}}"
      r_sumcap="{\"id\":\"mf5\",\"project_id\":\"$pid\",\"type\":\"codebase\",\"title\":\"Multi File Summary\",\"content\":\"$f13k\",\"source\":\"file\",\"keywords\":[\"overview\",\"doc\"],\"tags\":[\"summary\"],\"file_path\":\"multi.txt\",\"metadata\":{\"is_file_summary\":true,\"chunk_count\":2}}"
      r_c0="{\"id\":\"mf6\",\"project_id\":\"$pid\",\"type\":\"codebase\",\"title\":\"C1\",\"content\":\"0123456789\",\"source\":\"file\",\"tags\":[],\"file_path\":\"multi.txt\",\"metadata\":{\"chunk_index\":0},\"line_start\":1,\"line_end\":1}"
      r_c1="{\"id\":\"mf7\",\"project_id\":\"$pid\",\"type\":\"codebase\",\"title\":\"C2\",\"content\":\"0123456789\",\"source\":\"file\",\"tags\":[],\"file_path\":\"multi.txt\",\"metadata\":{\"chunk_index\":1},\"line_start\":2,\"line_end\":2}"
      r_sum_nokw="{\"id\":\"mf8\",\"project_id\":\"$pid\",\"type\":\"codebase\",\"title\":\"Multi File Summary\",\"content\":\"$f150\",\"source\":\"file\",\"tags\":[\"summary\"],\"file_path\":\"multi.txt\",\"metadata\":{\"is_file_summary\":true,\"chunk_count\":2}}"
      r_single="{\"id\":\"mf9\",\"project_id\":\"$pid\",\"type\":\"codebase\",\"title\":\"Single\",\"content\":\"0123456789\",\"source\":\"file\",\"tags\":[],\"file_path\":\"multi.txt\",\"metadata\":{\"chunk_index\":0},\"line_start\":1,\"line_end\":2}"
      r_sum_cc1="{\"id\":\"mf10\",\"project_id\":\"$pid\",\"type\":\"codebase\",\"title\":\"Multi File Summary\",\"content\":\"$f150\",\"source\":\"file\",\"tags\":[\"summary\"],\"file_path\":\"multi.txt\",\"metadata\":{\"is_file_summary\":true,\"chunk_count\":1}}"
      r_sum_over="{\"id\":\"mf11\",\"project_id\":\"$pid\",\"type\":\"codebase\",\"title\":\"Fit Title\",\"content\":\"$f13k\",\"source\":\"file\",\"context\":\"Chunk 1 of 1: fit.txt\",\"keywords\":[\"alpha\",\"beta\"],\"tags\":[\"t1\",\"tag-two\"],\"file_path\":\"fit.txt\",\"metadata\":{\"chunk_index\":0},\"line_start\":1,\"line_end\":1}"
      a100="$(printf '%100s' '' | tr ' ' a)"
      r_agent="{\"id\":\"mf12\",\"project_id\":\"$pid\",\"type\":\"general\",\"title\":\"Agent Note\",\"content\":\"$a100\",\"source\":\"agent\",\"tags\":[\"ops\",\"runbook\"],\"file_path\":null,\"metadata\":{}}"
      case "$STUB_SW_META" in
        fit) reply 200 "{\"memories\":[$r_fit],\"total\":1}" ;;
        drop) reply 200 "{\"memories\":[$r_drop],\"total\":1}" ;;
        sum_over) reply 200 "{\"memories\":[$r_sum_over],\"total\":1}" ;;
        huge) reply 200 "{\"memories\":[$r_huge],\"total\":1}" ;;
        summary) reply 200 "{\"memories\":[$r_sum],\"total\":1}" ;;
        summary_cap) reply 200 "{\"memories\":[$r_sumcap],\"total\":1}" ;;
        synth) reply 200 "{\"memories\":[$r_c0,$r_c1,$r_sum],\"total\":3}" ;;
        kw_multi) reply 200 "{\"memories\":[$r_c0,$r_c1,$r_sum_nokw],\"total\":3}" ;;
        kw_single) reply 200 "{\"memories\":[$r_single],\"total\":1}" ;;
        kw_cc1) reply 200 "{\"memories\":[$r_sum_cc1],\"total\":1}" ;;
        agent_row) reply 200 "{\"memories\":[$r_agent],\"total\":1}" ;;
        all) reply 200 "{\"memories\":[$r_fit,$r_drop,$r_huge,$r_sum],\"total\":4}" ;;
      esac
    fi
    [ -n "$STUB_SW_SHRUNK" ] && m3="$(printf '%s' "$m3" | sed 's/"line_end":3/"line_end":4/')"
    reply 200 "{\"memories\":[$m1,$m2,$m3,$m4,$m5$extra],\"total\":5}" ;;
  "GET /projects/"*"/memories?limit=100&offset="*)
    reply 200 '{"memories":[],"total":4}' ;;
  "POST /projects/"*"/heal")
    id="${path#/projects/}"; id="${id%/heal}"
    [ "$id" = "$STUB_SW_HEAL_FAIL" ] && reply 500 '{"error":"boom"}'
    hfile="$S/heal-count-$id"
    hcount=0; [ -f "$hfile" ] && hcount="$(cat "$hfile")"
    hcount=$((hcount + 1)); printf '%s' "$hcount" > "$hfile"
    echo "$id" >> "$S/heals"
    if [ "$hcount" -gt 1 ]; then
      reply 200 "{\"job_id\":\"job2-$id\",\"already_queued\":false,\"message\":\"Heal job queued\"}"
    else
      reply 200 "{\"job_id\":\"job-$id\",\"already_queued\":false,\"message\":\"Heal job queued\"}"
    fi ;;
  "GET /projects/"*"/jobs?job_type=reindex_repo&status=active&limit=100")
    pid="${path#/projects/}"; pid="${pid%%/jobs*}"
    def=0
    if [ -n "$STUB_SW_DEFERRED" ]; then
      old_ifs="$IFS"; IFS=,
      for spec in $STUB_SW_DEFERRED; do
        case "$spec" in
          "$pid":*)
            rest="${spec#"$pid":}"
            def="${rest%%:*}"
            ;;
        esac
      done
      IFS="$old_ifs"
    fi
    if [ "$def" -gt 0 ] && [ "${STUB_SW_REINDEX_POLLS:-0}" -gt 0 ]; then
      pfile="$S/reindex-polls-$pid"
      pcount=0; [ -f "$pfile" ] && pcount="$(cat "$pfile")"
      pcount=$((pcount + 1)); printf '%s' "$pcount" > "$pfile"
      if [ "$pcount" -gt 1 ] && [ "${STUB_SW_STATUS_FAIL_AFTER_FIRST:-0}" = "1" ]; then
        reply 500 '{"error":"transient"}'
      fi
      if [ "$pcount" -le "$STUB_SW_REINDEX_POLLS" ]; then
        reply 200 "{\"jobs\":[{\"id\":\"rj-$pid\",\"job_type\":\"reindex_repo\",\"status\":\"running\"}],\"total\":1}"
      fi
    fi
    reply 200 '{"jobs":[],"total":0}' ;;
  "GET /projects/"*"/status")
    pid="${path#/projects/}"; pid="${pid%/status}"
    def=0; fdef=0; pname="$pid"; inprog="false"; rj_st="completed"
    hcount=0; [ -f "$S/heal-count-$pid" ] && hcount="$(cat "$S/heal-count-$pid")"
    if [ -n "$STUB_SW_DEFERRED" ]; then
      old_ifs="$IFS"; IFS=,
      for spec in $STUB_SW_DEFERRED; do
        case "$spec" in
          "$pid":*)
            rest="${spec#"$pid":}"
            def="${rest%%:*}"; rest="${rest#*:}"
            fdef="${rest%%:*}"; rest="${rest#*:}"
            [ -n "$rest" ] && pname="$rest"
            ;;
        esac
      done
      IFS="$old_ifs"
    fi
    if [ "$hcount" -ge 2 ] && [ -n "$STUB_SW_DEFERRED_AFTER" ]; then
      old_ifs="$IFS"; IFS=,
      for spec in $STUB_SW_DEFERRED_AFTER; do
        case "$spec" in
          "$pid":*)
            rest="${spec#"$pid":}"
            def="${rest%%:*}"; rest="${rest#*:}"
            fdef="${rest%%:*}"; rest="${rest#*:}"
            [ -n "$rest" ] && pname="$rest"
            ;;
        esac
      done
      IFS="$old_ifs"
    fi
    rj="{\"id\":\"job-$pid\",\"job_type\":\"heal_embeddings\",\"status\":\"completed\"}"
    [ "$def" -gt 0 ] && rj="{\"id\":\"rj-$pid\",\"job_type\":\"reindex_repo\",\"status\":\"$rj_st\"},$rj"
    reply 200 "{\"project\":{\"id\":\"$pid\",\"slug\":\"s-$pid\",\"name\":\"$pname\"},\"indexing\":{\"in_progress\":$inprog},\"recent_jobs\":[$rj],\"heal\":{\"job_id\":\"job-$pid\",\"status\":\"completed\",\"rows_missing\":$((def + 5)),\"rows_processed\":$((def + 5)),\"rows_failed\":0,\"result\":{\"rows_missing\":$((def + 5)),\"reembedded\":5,\"deferred\":$def,\"files_deferred\":$fdef,\"failed\":0}}}" ;;
  "POST /projects/"*"/reindex")
    pid="${path#/projects/}"; pid="${pid%/reindex}"
    reply 200 "{\"job_id\":\"reindex-$pid\",\"message\":\"Reindex queued\"}" ;;
  "POST /status/jobs/"*"/cancel")
    job="${path#/status/jobs/}"; job="${job%/cancel}"; touch "$S/cancelled-$job"
    reply 200 "{\"id\":\"$job\",\"status\":\"cancelled\"}" ;;
  "GET /status/jobs/"*)
    job="${path##*/}"; st="$STUB_SW_JOB_STATUS"
    case "$job" in job2-*) [ -n "$STUB_SW_JOB2_STATUS" ] && st="$STUB_SW_JOB2_STATUS" ;; esac
    [ "job-$STUB_SW_FAIL_PROJECT" = "$job" ] && st=failed
    [ -e "$S/cancelled-$job" ] && st=cancelled
    reply 200 "{\"id\":\"$job\",\"job_type\":\"heal_embeddings\",\"status\":\"$st\"}" ;;
  *) reply 404 "{}" ;;
esac
FAKE
chmod +x "${SW_BIN}/docker" "${SW_FOLD_BIN}/curl"

# Pre-build the workspace fixture once so sw_setup_dir copies it instead of regenerating 100 KB files per test.
SW_WS_TPL="${WORK_ROOT}/sw-ws-tpl"
mkdir -p "${SW_WS_TPL}/ws"
printf '%100000s\n' '' | tr ' ' z > "${SW_WS_TPL}/ws/long.json"
printf 'aaaa\nbbbbbb\ncc\n' > "${SW_WS_TPL}/ws/small.txt"
printf '\303\251\303\251\303\251\303\251\n' > "${SW_WS_TPL}/ws/utf8.txt"
printf '%5000s\n' '' | tr ' ' a > "${SW_WS_TPL}/ws/fit.txt"
printf '%12000s\n' '' | tr ' ' b > "${SW_WS_TPL}/ws/drop.txt"
printf '%20000s\n' '' | tr ' ' c > "${SW_WS_TPL}/ws/huge.txt"
printf 'line1\nline2\n' > "${SW_WS_TPL}/ws/multi.txt"
printf '%50000s\n' '' | tr ' ' o > "${SW_WS_TPL}/outside.txt"
# Outside the workspaces, beside it: a root_path of ".../ws/.." would reach this.
printf '%100000s\n' '' | tr ' ' w > "${SW_WS_TPL}/long.json"

# A Gemini install with N Fold projects (default 3; pass 150 where pagination is under test) and two provider rows.
sw_setup_dir() {
  local root="$1" state="$2" n_projects="${3:-3}" i
  rm -rf "$state" "${root}/inst"
  mkdir -p "${state}/volumes/arc_fold-data" "${state}/volumes/arc_qdrant-data" "${root}/inst"
  printf 'fold-db-keep\n' > "${state}/volumes/arc_fold-data/fold.db"
  printf 'old-vectors\n' > "${state}/volumes/arc_qdrant-data/collection.bin"
  cp -a "${SW_WS_TPL}/ws" "${SW_WS_TPL}/outside.txt" "${SW_WS_TPL}/long.json" "${state}/"
  ln -s "${state}/outside.txt" "${state}/ws/link.txt"
  printf 'pg1 gemini\npg2 gemini\n' > "${state}/providers"
  : > "${state}/projects"
  for i in $(seq 1 "$n_projects"); do printf 'proj-%s\n' "$i" >> "${state}/projects"; done
  : > "${state}/api.log"; : > "${state}/heals"; : > "${state}/docker.log"
  rm -f "${state}"/cancelled-* "${state}"/status-polls-* "${state}"/reindex-polls-* "${state}"/heal-count-*
  touch "${state}/fold-up"
  cp "${DEPLOY_DIR}/upgrade.sh" "${root}/inst/upgrade.sh"
  printf 'ARC_VERSION=4.2.0\nFOLD_URL=http://fold:3030\nGOOGLE_API_KEY=AIzaSwitchTestKey\nOPENROUTER_API_KEY=\n' > "${root}/inst/.env" # secret-scan-ok: fake test value
  chmod 600 "${root}/inst/.env"
}
sw_setup() { sw_setup_dir "$SW_ROOT" "$SW_STATE" "${1:-3}"; }
sw_run() {
  ARC_FOLD_WORKSPACES_MOUNT="${SW_STATE}/ws/" PATH="${SW_BIN}:$PATH" STUB_SW_STATE="$SW_STATE" STUB_SW_FOLD_BIN="${STUB_SW_FOLD_BIN:-$SW_FOLD_BIN}" STUB_SW_TOKEN="$SW_TOKEN" \
    ARC_SWITCH_FOLD_WAIT_S=2 ARC_REBUILD_POLL_S="${ARC_REBUILD_POLL_S:-0}" "${SW_ROOT}/inst/upgrade.sh" "$@" 2>&1
}
sw_env_sum() { sha256sum "${1:-${SW_ROOT}/inst/.env}" | awk '{print $1}'; }

# 10a. Argument checks.
sw_setup
set +e
out="$(sw_run --switch-embedding-provider </dev/null)"; rc=$?
set -e
assert_eq "$rc" "2" "10a: a switch with no provider flag is refused"
assert_contains "$out" "--switch-embedding-provider needs the new provider" "10a: the refusal names the three flags"
set +e
out="$(sw_run v4.3.0 --switch-embedding-provider --fold-ollama-url http://ollama.test:11434 </dev/null)"; rc=$?
set -e
assert_eq "$rc" "2" "10a: a switch with a version is refused"
assert_contains "$out" "take no version" "10a: the version refusal says why"

# 10b. Same provider: nothing to switch, nothing touched, and the way to finish a stopped switch.
sw_setup
before="$(sw_env_sum)"
set +e
out="$(sw_run --switch-embedding-provider --fold-gemini-key-file "$EMB_KEY_FILE" --yes </dev/null)"; rc=$?
set -e
assert_eq "$rc" "2" "10b: switching to the provider Fold already uses is refused"
assert_contains "$out" "Fold already uses Google Gemini for embeddings, so there is nothing to switch. Nothing was changed." "10b: the refusal names the current provider"
assert_contains "$out" "./upgrade.sh --rebuild-embeddings" "10b: the refusal names the rebuild for a stopped switch"
assert_eq "$(wc -c < "${SW_STATE}/api.log" | tr -d ' ')" "0" "10b: Fold's API is not called"
assert_eq "$(sw_env_sum)" "$before" "10b: .env is unchanged"

# 10c. No current provider: nothing to switch from.
sw_setup
sed -i '/^GOOGLE_API_KEY=/d' "${SW_ROOT}/inst/.env"
set +e
out="$(sw_run --switch-embedding-provider --fold-ollama-url http://ollama.test:11434 --yes </dev/null)"; rc=$?
set -e
assert_eq "$rc" "2" "10c: a switch with no current provider is refused"
assert_contains "$out" "has no embedding provider yet, so there is nothing to switch from" "10c: the refusal says to add one instead"

# 10d. Fold not answering: stop before anything changes.
sw_setup
rm -f "${SW_STATE}/fold-up"
before="$(sw_env_sum)"
set +e
out="$(sw_run --switch-embedding-provider --fold-ollama-url http://ollama.test:11434 --yes </dev/null)"; rc=$?
set -e
assert_eq "$rc" "1" "10d: a switch with Fold down stops"
assert_contains "$out" "Fold is not answering" "10d: the stop says Fold is not answering"
assert_eq "$(sw_env_sum)" "$before" "10d: .env is unchanged"
assert_eq "$([[ -d "${SW_STATE}/volumes/arc_qdrant-data" ]] && echo kept || echo gone)" "kept" "10d: the vectors are kept"

# 10e. No terminal and no --yes: stop after counting, before anything changes.
sw_setup
before="$(sw_env_sum)"
set +e
out="$(setsid -w env PATH="${SW_BIN}:$PATH" STUB_SW_STATE="$SW_STATE" STUB_SW_FOLD_BIN="$SW_FOLD_BIN" STUB_SW_TOKEN="$SW_TOKEN" \
  ARC_SWITCH_FOLD_WAIT_S=2 ARC_REBUILD_POLL_S=0 "${SW_ROOT}/inst/upgrade.sh" --switch-embedding-provider --fold-ollama-url http://ollama.test:11434 </dev/null 2>&1)"; rc=$?
set -e
assert_eq "$rc" "2" "10e: without a terminal or --yes the switch stops"
assert_contains "$out" "Re-run with --yes to go ahead. Nothing was changed." "10e: the stop names --yes"
assert_not_contains "$(cat "${SW_STATE}/api.log")" "DELETE" "10e: no provider is removed"
assert_eq "$(sw_env_sum)" "$before" "10e: .env is unchanged"

# 10f-10h. Run the three 150-project pagination suites in parallel (isolated dirs/state)
#          so full 2-page coverage stays fast.
SW_ROOT_10F="${WORK_ROOT}/sw-10f"; SW_STATE_10F="${SW_ROOT_10F}/state"
SW_ROOT_10G="${WORK_ROOT}/sw-10g"; SW_STATE_10G="${SW_ROOT_10G}/state"
SW_ROOT_10H="${WORK_ROOT}/sw-10h"; SW_STATE_10H="${SW_ROOT_10H}/state"
sw_setup_dir "$SW_ROOT_10F" "$SW_STATE_10F" 150
sw_setup_dir "$SW_ROOT_10G" "$SW_STATE_10G" 150
sw_setup_dir "$SW_ROOT_10H" "$SW_STATE_10H" 10
before_10f="$(sw_env_sum "${SW_ROOT_10F}/inst/.env")"

pid_10f=""
if command -v script >/dev/null 2>&1; then
  (
    sw_cmd="env ARC_FOLD_WORKSPACES_MOUNT='${SW_STATE_10F}/ws/' PATH='${SW_BIN}:$PATH' STUB_SW_STATE='${SW_STATE_10F}' STUB_SW_FOLD_BIN='${SW_FOLD_BIN}' STUB_SW_TOKEN='${SW_TOKEN}' ARC_SWITCH_FOLD_WAIT_S=2 ARC_REBUILD_POLL_S=0 '${SW_ROOT_10F}/inst/upgrade.sh' --switch-embedding-provider --fold-ollama-url http://ollama.test:11434"
    { sleep 1; printf 'n\n'; } | script -qec "$sw_cmd" /dev/null > "${SW_ROOT_10F}/out" 2>&1 || true
  ) &
  pid_10f=$!
fi

(
  rc=0
  ARC_FOLD_WORKSPACES_MOUNT="${SW_STATE_10G}/ws/" PATH="${SW_BIN}:$PATH" STUB_SW_STATE="$SW_STATE_10G" STUB_SW_FOLD_BIN="$SW_FOLD_BIN" STUB_SW_TOKEN="$SW_TOKEN" \
    ARC_SWITCH_FOLD_WAIT_S=2 ARC_REBUILD_POLL_S=0 "${SW_ROOT_10G}/inst/upgrade.sh" --switch-embedding-provider --fold-ollama-url http://ollama.test:11434/ --yes </dev/null > "${SW_ROOT_10G}/out" 2>&1 || rc=$?
  printf '%s' "$rc" > "${SW_ROOT_10G}/rc"
) &
pid_10g=$!

(
  rc1=0
  STUB_SW_FAIL_PROJECT=proj-7 ARC_FOLD_WORKSPACES_MOUNT="${SW_STATE_10H}/ws/" PATH="${SW_BIN}:$PATH" STUB_SW_STATE="$SW_STATE_10H" STUB_SW_FOLD_BIN="$SW_FOLD_BIN" STUB_SW_TOKEN="$SW_TOKEN" \
    ARC_SWITCH_FOLD_WAIT_S=2 ARC_REBUILD_POLL_S=0 "${SW_ROOT_10H}/inst/upgrade.sh" --switch-embedding-provider --fold-ollama-url http://ollama.test:11434 --yes </dev/null > "${SW_ROOT_10H}/out1" 2>&1 || rc1=$?
  printf '%s' "$rc1" > "${SW_ROOT_10H}/rc1"
  : > "${SW_STATE_10H}/projects"
  for i in $(seq 1 150); do printf 'proj-%s\n' "$i" >> "${SW_STATE_10H}/projects"; done
  : > "${SW_STATE_10H}/heals"
  rc2=0
  ARC_FOLD_WORKSPACES_MOUNT="${SW_STATE_10H}/ws/" PATH="${SW_BIN}:$PATH" STUB_SW_STATE="$SW_STATE_10H" STUB_SW_FOLD_BIN="$SW_FOLD_BIN" STUB_SW_TOKEN="$SW_TOKEN" \
    ARC_SWITCH_FOLD_WAIT_S=2 ARC_REBUILD_POLL_S=0 "${SW_ROOT_10H}/inst/upgrade.sh" --rebuild-embeddings --yes </dev/null > "${SW_ROOT_10H}/out2" 2>&1 || rc2=$?
  printf '%s' "$rc2" > "${SW_ROOT_10H}/rc2"
) &
pid_10h=$!

if [[ -n "$pid_10f" ]]; then wait "$pid_10f" || true; fi
wait "$pid_10g" || true
wait "$pid_10h" || true

# 10f. Answering n at the y/N question cancels with nothing changed; the question names the project count.
if command -v script >/dev/null 2>&1; then
  out="$(cat "${SW_ROOT_10F}/out")"
  assert_contains "$out" "Switching Fold from Google Gemini to Ollama rebuilds the memory search vectors of 150 project(s) and keeps Fold's data. Unchanged files: embedding calls only. Files that changed since they were indexed, or that failed before, are re-indexed, which also calls your language model." "10f: the question names both providers, project count, and changed-file LLM reindex"
  assert_contains "$out" "Continue? [y/N]" "10f: the question defaults to no"
  assert_contains "$out" "Estimated tokens: up to about 4,026,900 to 10,738,400 (the provider's own count may differ), sent to Ollama (OLLAMA_URL in .env)." "10l: the token estimate counts whole source lines, names the provider and its .env variable"
  assert_contains "$out" "Runs on your Ollama: no API cost." "10l: an Ollama switch says it has no API cost"
  est_at="$(grep -n 'Estimated tokens' <<< "$out" | head -n 1 | cut -d: -f1)"
  ask_at="$(grep -n 'Continue? \[y/N\]' <<< "$out" | head -n 1 | cut -d: -f1)"
  if [[ -n "$est_at" && -n "$ask_at" ]] && (( est_at <= ask_at )); then
    pass "10l: the estimate comes before the y/N question"
  else
    fail "10l: estimate not before the question (estimate=$est_at question=$ask_at)"
  fi
  assert_contains "$out" "Cancelled. Nothing was changed." "10f: n cancels"
  assert_not_contains "$(cat "${SW_STATE_10F}/api.log")" "DELETE" "10f: a cancelled switch removes no provider"
  assert_eq "$(sw_env_sum "${SW_ROOT_10F}/inst/.env")" "$before_10f" "10f: a cancelled switch leaves .env unchanged"
else
  fail "script command not available to test the switch question"
fi

# 10g. The switch, Gemini to Ollama, with --yes.
rc="$(cat "${SW_ROOT_10G}/rc")"
out="$(cat "${SW_ROOT_10G}/out")"
assert_eq "$rc" "0" "10g: the switch completes"
assert_contains "$out" "Done: Fold now uses Ollama for embeddings, and the vectors of 150 project(s) were rebuilt." "10g: the switch says what it did"
assert_eq "$(grep -c '^DELETE /providers/embedding/' "${SW_STATE_10G}/api.log")" "2" "10g: every old provider row is removed"
assert_eq "$(wc -l < "${SW_STATE_10G}/providers" | tr -d ' ')" "0" "10g: Fold's provider table is left empty for the new one to seed"
assert_eq "$(cat "${SW_STATE_10G}/volumes/arc_fold-data/fold.db")" "fold-db-keep" "10g: fold-data is kept"
assert_not_contains "$(cat "${SW_STATE_10G}/docker.log")" "arc_fold-data" "10g: fold-data is never touched"
assert_contains "$(cat "${SW_STATE_10G}/docker.log")" "volume rm arc_qdrant-data" "10g: qdrant-data (the vectors) is removed"
assert_eq "$([[ -e "${SW_STATE_10G}/volumes/arc_qdrant-data/collection.bin" ]] && echo old || echo fresh)" "fresh" "10g: the old vectors are gone"
assert_eq "$(grep -c '^OLLAMA_URL=http://ollama.test:11434$' "${SW_ROOT_10G}/inst/.env")" "1" "10g: .env gets the new provider"
assert_eq "$(grep -c '^GOOGLE_API_KEY=$' "${SW_ROOT_10G}/inst/.env")" "1" "10g: .env empties the old provider"
assert_eq "$(grep -c '^OPENROUTER_API_KEY=$' "${SW_ROOT_10G}/inst/.env")" "1" "10g: the third provider stays empty"
assert_eq "$(stat -c '%a' "${SW_ROOT_10G}/inst/.env")" "600" "10g: .env stays mode 600"
pre_switch="$(find "${SW_ROOT_10G}/inst" -maxdepth 1 -name '.env.pre-switch.*' | head -n 1)"
assert_eq "$(stat -c '%a' "$pre_switch" 2>/dev/null)" "600" "10g: the previous .env is kept, mode 600"
assert_eq "$(sort -u "${SW_STATE_10G}/heals" | wc -l | tr -d ' ')" "150" "10g: every project, across both pages, is healed"
assert_not_contains "$(cat "${SW_STATE_10G}/api.log")" "reindex" "10g: no reindex (it would re-summarise through the model)"
assert_not_contains "$out" "$SW_TOKEN" "10g: the token is never printed"
assert_not_contains "$(cat "${SW_STATE_10G}/docker.log")" "$SW_TOKEN" "10g: the token is never on a host command line"
assert_not_contains "$out" "AIzaSwitchTestKey" "10g: the old key is never printed"
assert_not_contains "$(cat "${SW_STATE_10G}/api.log")" "ARGV AUTH" "10g: the token reaches curl over stdin, never its command line"
assert_contains "$out" "Estimated tokens: up to about 4,026,900 to 10,738,400" "10l: the estimate shows with --yes too"
assert_not_contains "$out" "zzzzzzzzzz" "10u: no file text leaves the fold container"
assert_not_contains "$(cat "${SW_STATE_10G}/docker.log")" "zzzzzzzzzz" "10u: no file text reaches a host command line"
dl="$(cat "${SW_STATE_10G}/docker.log")"
# fold sh calls, in order: project ids, memory pages (the estimate), provider removal, heals.
del_at="$(grep -n 'exec -T fold sh -c' <<< "$dl" | sed -n 3p | cut -d: -f1)"
stop_at="$(grep -n '^compose stop fold qdrant$' <<< "$dl" | head -n 1 | cut -d: -f1)"
up_at="$(grep -n '^compose up -d$' <<< "$dl" | head -n 1 | cut -d: -f1)"
heal_at="$(grep -n 'exec -T fold sh -c' <<< "$dl" | sed -n 4p | cut -d: -f1)"
if [[ -n "$del_at" && -n "$stop_at" && -n "$up_at" && -n "$heal_at" ]] && (( del_at < stop_at && stop_at < up_at && up_at < heal_at )); then
  pass "10g: remove the provider, then stop and wipe, then start, then heal"
else
  fail "10g: switch steps out of order (remove=$del_at stop=$stop_at up=$up_at heal=$heal_at)"
fi

# 10h. A heal that fails is named, and the rebuild can be run again.
rc="$(cat "${SW_ROOT_10H}/rc1")"
out="$(cat "${SW_ROOT_10H}/out1")"
assert_eq "$rc" "1" "10h: a failed heal fails the switch"
assert_contains "$out" "1 project(s) did not finish rebuilding" "10h: the failure counts the projects left"
assert_contains "$out" "./upgrade.sh --rebuild-embeddings" "10h: the failure names the rebuild"
rc="$(cat "${SW_ROOT_10H}/rc2")"
out="$(cat "${SW_ROOT_10H}/out2")"
assert_eq "$rc" "0" "10h: --rebuild-embeddings finishes the job"
assert_contains "$out" "Done: the vectors of 150 project(s) were rebuilt." "10h: the rebuild says what it did"
assert_eq "$(sort -u "${SW_STATE_10H}/heals" | wc -l | tr -d ' ')" "150" "10h: the rebuild heals every project"
assert_not_contains "$(cat "${SW_STATE_10H}/docker.log")" "volume rm arc_fold-data" "10h: the rebuild never touches fold-data"

# 10i. Heals that never end stop at the time limit with a plain line.
sw_setup 5
set +e
out="$(STUB_SW_JOB_STATUS=running ARC_REBUILD_TIMEOUT_S=0 sw_run --rebuild-embeddings --yes </dev/null)"; rc=$?
set -e
assert_eq "$rc" "1" "10i: heals still running at the limit fail the rebuild"
assert_contains "$out" "5 project(s) did not finish rebuilding (failed, or still waiting after 0 seconds)" "10i: the limit is named"
assert_eq "$(grep -c '^POST /status/jobs/.*/cancel$' "${SW_STATE}/api.log")" "5" "10i: every heal still running at the limit is cancelled"
assert_contains "$out" "Cancelled the rebuild of 5 project(s), so Fold makes no further embedding calls for them" "10i: the cancel is reported"

# 10j. Fold that doesn't come back after the switch names the way to finish.
sw_setup
set +e
out="$(STUB_SW_FOLD_STAYS_DOWN=1 sw_run --switch-embedding-provider --fold-ollama-url http://ollama.test:11434 --yes </dev/null)"; rc=$?
set -e
assert_eq "$rc" "1" "10j: Fold not coming back fails the switch"
assert_contains "$out" "Fold did not come back" "10j: the failure says so"
assert_contains "$out" "./upgrade.sh --rebuild-embeddings" "10j: the failure names the rebuild"

# 10j2. A failed `docker compose up -d` during switch still prints the rebuild hint.
sw_setup
set +e
out="$(STUB_SW_UP_FAIL=1 sw_run --switch-embedding-provider --fold-ollama-url http://ollama.test:11434 --yes </dev/null)"; rc=$?
set -e
assert_eq "$rc" "1" "10j2: failed compose up -d fails the switch with exit 1"
assert_contains "$out" "containers did not start or Fold did not come back" "10j2: failed compose up -d explains start failure"
assert_contains "$out" "./upgrade.sh --rebuild-embeddings" "10j2: failed compose up -d prints rebuild hint"

# 10m. Fold refusing the token (401): stop, never "0 projects".
sw_setup
set +e
out="$(STUB_SW_EXPECT_AUTH=fold_other123_x sw_run --rebuild-embeddings --yes </dev/null)"; rc=$? # secret-scan-ok: fake test value
set -e
assert_eq "$rc" "1" "10m: a rebuild Fold refuses (401) fails"
assert_contains "$out" "could not read Fold's projects" "10m: the refusal is named, not counted as 0 projects"
assert_not_contains "$out" "0 project(s) were rebuilt" "10m: no false success"

# 10n. --dry-run is refused rather than ignored.
sw_setup
before="$(sw_env_sum)"
for mode in --switch-embedding-provider --rebuild-embeddings; do
  set +e
  if [[ "$mode" == "--rebuild-embeddings" ]]; then
    out="$(sw_run "$mode" --dry-run --yes </dev/null)"; rc=$?
  else
    out="$(sw_run "$mode" --fold-ollama-url http://ollama.test:11434 --dry-run --yes </dev/null)"; rc=$?
  fi
  set -e
  assert_eq "$rc" "2" "10n: ${mode} --dry-run is refused"
  assert_contains "$out" "--dry-run does not cover" "10n: ${mode} --dry-run says so"
done
assert_eq "$(wc -c < "${SW_STATE}/api.log" | tr -d ' ')" "0" "10n: a refused dry run calls nothing"
assert_eq "$(sw_env_sum)" "$before" "10n: a refused dry run leaves .env unchanged"

# 10o. --rebuild-embeddings takes no provider flag.
set +e
out="$(sw_run --rebuild-embeddings --fold-ollama-url http://ollama.test:11434 --yes </dev/null)"; rc=$?
set -e
assert_eq "$rc" "2" "10o: --rebuild-embeddings with a provider flag is refused"
assert_contains "$out" "takes no provider flag" "10o: the refusal says why"

# 10p, 10q, 10s, 10v, 10w, 10x, 10y, 10z: run independent switch/estimate/signal subtests
# in parallel using isolated SW_ROOT/SW_STATE dirs, then run all assertions sequentially.
sw_run_dir() {
  local root="$1" state="$2"
  shift 2
  ARC_FOLD_WORKSPACES_MOUNT="${state}/ws/" PATH="${SW_BIN}:$PATH" STUB_SW_STATE="$state" \
    STUB_SW_FOLD_BIN="${STUB_SW_FOLD_BIN:-$SW_FOLD_BIN}" STUB_SW_TOKEN="$SW_TOKEN" \
    ARC_SWITCH_FOLD_WAIT_S=2 ARC_REBUILD_POLL_S="${ARC_REBUILD_POLL_S:-0}" \
    "${root}/inst/upgrade.sh" "$@" 2>&1
}

SW_P1_R="${WORK_ROOT}/sw-10p1"; SW_P1_S="${SW_P1_R}/state"; sw_setup_dir "$SW_P1_R" "$SW_P1_S" 5
SW_P2_R="${WORK_ROOT}/sw-10p2"; SW_P2_S="${SW_P2_R}/state"; sw_setup_dir "$SW_P2_R" "$SW_P2_S" 5
SW_Q1_R="${WORK_ROOT}/sw-10q1"; SW_Q1_S="${SW_Q1_R}/state"; sw_setup_dir "$SW_Q1_R" "$SW_Q1_S" 12
SW_Q2_R="${WORK_ROOT}/sw-10q2"; SW_Q2_S="${SW_Q2_R}/state"; sw_setup_dir "$SW_Q2_R" "$SW_Q2_S" 12
SW_S1_R="${WORK_ROOT}/sw-10s1"; SW_S1_S="${SW_S1_R}/state"; sw_setup_dir "$SW_S1_R" "$SW_S1_S" 10
printf 'FOLD_VERSION=0.6.3-practice.5\n' >> "${SW_S1_R}/inst/.env"
SW_S2_R="${WORK_ROOT}/sw-10s2"; SW_S2_S="${SW_S2_R}/state"; sw_setup_dir "$SW_S2_R" "$SW_S2_S" 10
printf 'FOLD_IMAGE=ghcr.io/1p-dev/fold-community-staging:0.6.3-practice.4\nFOLD_VERSION=0.6.3-practice.5\n' >> "${SW_S2_R}/inst/.env"
SW_S3_R="${WORK_ROOT}/sw-10s3"; SW_S3_S="${SW_S3_R}/state"; sw_setup_dir "$SW_S3_R" "$SW_S3_S" 2
printf 'FOLD_VERSION=0.6.3-practice.10\n' >> "${SW_S3_R}/inst/.env"
SW_S4_R="${WORK_ROOT}/sw-10s4"; SW_S4_S="${SW_S4_R}/state"; sw_setup_dir "$SW_S4_R" "$SW_S4_S" 10
sed -i 's/^GOOGLE_API_KEY=.*/GOOGLE_API_KEY=/; s/^OPENROUTER_API_KEY=.*/OPENROUTER_API_KEY=sk-or-test/' "${SW_S4_R}/inst/.env" # secret-scan-ok: fake test value
SW_V_R="${WORK_ROOT}/sw-10v"; SW_V_S="${SW_V_R}/state"; sw_setup_dir "$SW_V_R" "$SW_V_S" 3
before_10v="$(sw_env_sum "${SW_V_R}/inst/.env")"
SW_W1_R="${WORK_ROOT}/sw-10w1"; SW_W1_S="${SW_W1_R}/state"; sw_setup_dir "$SW_W1_R" "$SW_W1_S" 2
SW_W2_R="${WORK_ROOT}/sw-10w2"; SW_W2_S="${SW_W2_R}/state"; sw_setup_dir "$SW_W2_R" "$SW_W2_S" 2
SW_X_R="${WORK_ROOT}/sw-10x"; SW_X_S="${SW_X_R}/state"; sw_setup_dir "$SW_X_R" "$SW_X_S" 3
SW_Y1_R="${WORK_ROOT}/sw-10y1"; SW_Y1_S="${SW_Y1_R}/state"; sw_setup_dir "$SW_Y1_R" "$SW_Y1_S" 2
SW_Y2_R="${WORK_ROOT}/sw-10y2"; SW_Y2_S="${SW_Y2_R}/state"; sw_setup_dir "$SW_Y2_R" "$SW_Y2_S" 2
SW_Z1_R="${WORK_ROOT}/sw-10z1"; SW_Z1_S="${SW_Z1_R}/state"; sw_setup_dir "$SW_Z1_R" "$SW_Z1_S" 2

(
  env ARC_FOLD_WORKSPACES_MOUNT="${SW_P1_S}/ws/" PATH="${SW_BIN}:$PATH" STUB_SW_STATE="$SW_P1_S" STUB_SW_FOLD_BIN="$SW_FOLD_BIN" STUB_SW_TOKEN="$SW_TOKEN" \
    STUB_SW_JOB_STATUS=running ARC_SWITCH_FOLD_WAIT_S=2 ARC_REBUILD_POLL_S=1 ARC_REBUILD_TIMEOUT_S=600 \
    "${SW_P1_R}/inst/upgrade.sh" --switch-embedding-provider --fold-ollama-url http://ollama.test:11434 --yes > "${SW_P1_R}/out" 2>&1 </dev/null &
  pid=$!; rc=0
  for _ in $(seq 1 300); do [[ "$(wc -l < "${SW_P1_S}/heals" | tr -d ' ')" == "5" ]] && grep -q '^GET /status/jobs/' "${SW_P1_S}/api.log" && break; sleep 0.1; done
  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" || rc=$?
  printf '%s' "$rc" > "${SW_P1_R}/rc"
) & pid_10p1=$!

(
  env ARC_FOLD_WORKSPACES_MOUNT="${SW_P2_S}/ws/" PATH="${SW_BIN}:$PATH" STUB_SW_STATE="$SW_P2_S" STUB_SW_FOLD_BIN="$SW_FOLD_BIN" STUB_SW_TOKEN="$SW_TOKEN" \
    STUB_SW_JOB_STATUS=running ARC_SWITCH_FOLD_WAIT_S=2 ARC_REBUILD_POLL_S=1 ARC_REBUILD_TIMEOUT_S=600 \
    "${SW_P2_R}/inst/upgrade.sh" --rebuild-embeddings --yes > "${SW_P2_R}/out" 2>&1 </dev/null &
  pid=$!; rc=0
  for _ in $(seq 1 300); do [[ "$(wc -l < "${SW_P2_S}/heals" | tr -d ' ')" == "5" ]] && grep -q '^GET /status/jobs/' "${SW_P2_S}/api.log" && break; sleep 0.1; done
  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" || rc=$?
  printf '%s' "$rc" > "${SW_P2_R}/rc"
) & pid_10p2=$!

(
  rc=0; STUB_SW_JOB_STATUS=running STUB_SW_HEAL_FAIL=proj-10 sw_run_dir "$SW_Q1_R" "$SW_Q1_S" --rebuild-embeddings --yes </dev/null > "${SW_Q1_R}/out" || rc=$?
  printf '%s' "$rc" > "${SW_Q1_R}/rc"
) & pid_10q1=$!

(
  rc=0; STUB_SW_JOB_STATUS=running STUB_SW_FAIL_PROJECT=proj-7 ARC_REBUILD_TIMEOUT_S=600 sw_run_dir "$SW_Q2_R" "$SW_Q2_S" --rebuild-embeddings --yes </dev/null > "${SW_Q2_R}/out" || rc=$?
  printf '%s' "$rc" > "${SW_Q2_R}/rc"
) & pid_10q2=$!

( rc=0; sw_run_dir "$SW_S1_R" "$SW_S1_S" --rebuild-embeddings --yes --verbose </dev/null > "${SW_S1_R}/out" || rc=$?; printf '%s' "$rc" > "${SW_S1_R}/rc" ) & pid_10s1=$!
( sw_run_dir "$SW_S2_R" "$SW_S2_S" --rebuild-embeddings --yes --verbose </dev/null > "${SW_S2_R}/out" || true ) & pid_10s2=$!
( sw_run_dir "$SW_S3_R" "$SW_S3_S" --rebuild-embeddings --yes --verbose </dev/null > "${SW_S3_R}/out" || true ) & pid_10s3=$!
( sw_run_dir "$SW_S4_R" "$SW_S4_S" --rebuild-embeddings --yes </dev/null > "${SW_S4_R}/out" || true ) & pid_10s4=$!

(
  env ARC_FOLD_WORKSPACES_MOUNT="${SW_V_S}/ws/" PATH="${SW_BIN}:$PATH" STUB_SW_STATE="$SW_V_S" STUB_SW_FOLD_BIN="$SW_FOLD_BIN" STUB_SW_TOKEN="$SW_TOKEN" STUB_SW_MEM_SLOW=0.15 \
    ARC_SWITCH_FOLD_WAIT_S=2 ARC_REBUILD_POLL_S=0 "${SW_V_R}/inst/upgrade.sh" --switch-embedding-provider \
    --fold-ollama-url http://ollama.test:11434 --yes > "${SW_V_R}/out" 2>&1 </dev/null &
  pid=$!; rc=0
  for _ in $(seq 1 400); do grep -q 'memories' "${SW_V_S}/api.log" && break; sleep 0.05; done
  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" || rc=$?
  sleep 0.3
  printf '%s' "$rc" > "${SW_V_R}/rc"
) & pid_10v=$!

( STUB_SW_EVIL=1 sw_run_dir "$SW_W1_R" "$SW_W1_S" --rebuild-embeddings --yes --verbose </dev/null > "${SW_W1_R}/out" || true ) & pid_10w1=$!
( STUB_SW_EVIL_ROOT=1 sw_run_dir "$SW_W2_R" "$SW_W2_S" --rebuild-embeddings --yes --verbose </dev/null > "${SW_W2_R}/out" || true ) & pid_10w2=$!
( rc=0; STUB_SW_NULL_ROOT=proj-2 sw_run_dir "$SW_X_R" "$SW_X_S" --rebuild-embeddings --yes --verbose </dev/null > "${SW_X_R}/out" || rc=$?; printf '%s' "$rc" > "${SW_X_R}/rc" ) & pid_10x=$!
( STUB_SW_UTF8=1 sw_run_dir "$SW_Y1_R" "$SW_Y1_S" --rebuild-embeddings --yes --verbose </dev/null > "${SW_Y1_R}/out" || true ) & pid_10y1=$!
( STUB_SW_SHRUNK=1 sw_run_dir "$SW_Y2_R" "$SW_Y2_S" --rebuild-embeddings --yes --verbose </dev/null > "${SW_Y2_R}/out" || true ) & pid_10y2=$!
( STUB_SW_NOCHUNK=1 sw_run_dir "$SW_Z1_R" "$SW_Z1_S" --rebuild-embeddings --yes --verbose </dev/null > "${SW_Z1_R}/out" || true ) & pid_10z1=$!

for p in "$pid_10p1" "$pid_10p2" "$pid_10q1" "$pid_10q2" "$pid_10s1" "$pid_10s2" "$pid_10s3" "$pid_10s4" "$pid_10v" "$pid_10w1" "$pid_10w2" "$pid_10x" "$pid_10y1" "$pid_10y2" "$pid_10z1"; do
  wait "$p" || true
done

# 10p. TERM (as from Ctrl-C) during the rebuild cancels every heal started, and says which.
rc="$(cat "${SW_P1_R}/rc")"
out="$(cat "${SW_P1_R}/out")"
assert_eq "$rc" "130" "10p: TERM during the rebuild stops the switch"
assert_contains "$out" "Stopping: cancelling the rebuild..." "10p: the stop says it is cancelling"
assert_eq "$(grep -c '^POST /status/jobs/.*/cancel$' "${SW_P1_S}/api.log")" "5" "10p: every heal started is cancelled"
assert_eq "$(find "$SW_P1_S" -maxdepth 1 -name 'cancelled-job-*' | wc -l | tr -d ' ')" "5" "10p: Fold sees all 5 cancels"
assert_contains "$out" "Cancelled the rebuild of 5 project(s), so Fold makes no further embedding calls for them (jobs: job-proj-1 job-proj-2" "10p: the cancelled jobs are listed"
assert_not_contains "$out" "could not confirm" "10p: every cancel is read back as cancelled"

# 10p. The same for --rebuild-embeddings.
rc="$(cat "${SW_P2_R}/rc")"
assert_eq "$rc" "130" "10p: TERM during --rebuild-embeddings stops it"
assert_eq "$(grep -c '^POST /status/jobs/.*/cancel$' "${SW_P2_S}/api.log")" "5" "10p: --rebuild-embeddings cancels every heal started"

# 10q. A failure part way cancels what was started: a heal Fold won't start, and a heal that fails.
rc="$(cat "${SW_Q1_R}/rc")"
out="$(cat "${SW_Q1_R}/out")"
assert_eq "$rc" "1" "10q: a heal Fold won't start fails the rebuild"
assert_contains "$out" "Fold did not start the rebuild of project proj-10." "10q: the project is named"
assert_eq "$(grep -c '^POST /status/jobs/.*/cancel$' "${SW_Q1_S}/api.log")" "9" "10q: the 9 heals already started are cancelled"
assert_contains "$out" "Cancelled the rebuild of 9 project(s)" "10q: the cancel is reported"
rc="$(cat "${SW_Q2_R}/rc")"
assert_eq "$rc" "1" "10q: one failed heal stops the rebuild at once"
assert_eq "$(grep -c '^POST /status/jobs/.*/cancel$' "${SW_Q2_S}/api.log")" "11" "10q: the 11 still running are cancelled"
assert_not_contains "$(cat "${SW_Q2_S}/api.log")" "POST /status/jobs/job-proj-7/cancel" "10q: the failed one needs no cancel"

# 10s. The estimate follows the installed Fold: the capped heal (practice.5 and later)
#      sends at most 12,288 B a row; practice.4 is uncapped.
rc="$(cat "${SW_S1_R}/rc")"
out="$(cat "${SW_S1_R}/out")"
assert_eq "$rc" "0" "10s: a capped estimate runs"
# 10 x ((400+3200) + (12288 + 10 + 24) + (10 + 2 + 10 + 24) + (401+3200)) = 195,690 B
assert_contains "$out" "Estimated tokens: up to about 48,922 to 130,460 (the provider's own count may differ), sent to Google Gemini (GOOGLE_API_KEY in .env)." "10s: practice.5 caps each row at 12,288 B"
assert_contains "$out" "Cost at published prices: about US\$0.02 on a paid Gemini key (US\$0.15 per million tokens); no charge on the free tier, within its limits." "10s: the Gemini cost line is the high end at published prices"
assert_contains "$out" "Estimate detail: 195690 bytes to send; per-row cap: 12288 bytes a row; Fold 0.6.3-practice.5; keywords estimated, ≤512 B per file summary; agent metadata estimated, ≤3200 B per agent row." "10s: --verbose gives the byte total and keywords/agent notes for the VM match test"
out="$(cat "${SW_S2_R}/out")"
assert_contains "$out" "Estimate detail: 1073840 bytes to send; per-row cap: none; Fold 0.6.3-practice.4; keywords estimated, ≤512 B per file summary; agent metadata estimated, ≤3200 B per agent row." "10s: FOLD_IMAGE's practice.4 tag wins and is uncapped"
assert_contains "$out" "Cost at published prices: about US\$0.11 on a paid Gemini key" "10s: the uncapped Gemini cost"
out="$(cat "${SW_S3_R}/out")"
assert_contains "$out" "per-row cap: 12288 bytes a row; Fold 0.6.3-practice.10; keywords estimated, ≤512 B per file summary; agent metadata estimated, ≤3200 B per agent row." "10s: practice.10 counts as after practice.5"
out="$(cat "${SW_S4_R}/out")"
assert_contains "$out" "Cost at published prices: about US\$0.01 (US\$0.02 per million tokens)." "10s: the OpenRouter cost line"

# 10t. An estimate that can't be made stops before anything changes.
sw_setup 4
before="$(sw_env_sum)"
set +e
out="$(STUB_SW_MEM_FAIL=proj-3 sw_run --switch-embedding-provider --fold-ollama-url http://ollama.test:11434 --yes </dev/null)"; rc=$?
set -e
assert_eq "$rc" "1" "10t: a failed estimate stops the switch"
assert_contains "$out" "could not estimate the rebuild" "10t: the failure says so"
assert_not_contains "$(cat "${SW_STATE}/api.log")" "DELETE" "10t: no provider is removed"
assert_eq "$(sw_env_sum)" "$before" "10t: .env is unchanged"

# 10v. TERM during the estimate (before the y/N) stops cleanly: nothing removed, started or changed.
rc="$(cat "${SW_V_R}/rc")"
assert_eq "$rc" "130" "10v: TERM during the estimate stops at once"
assert_not_contains "$(cat "${SW_V_S}/api.log")" "DELETE" "10v: no provider is removed"
assert_not_contains "$(cat "${SW_V_S}/api.log")" "/heal" "10v: no heal is started"
assert_eq "$(sw_env_sum "${SW_V_R}/inst/.env")" "$before_10v" "10v: .env is unchanged"

# 10w. The estimate reads no file outside the workspaces: a file_path climbing out
#      with "..", a symlink pointing out, and a root_path resolving outside read
#      nothing (only their summaries count).
out="$(cat "${SW_W1_R}/out")"
# 2 x (107,384 + (10+29) + (10+23)) = 214,912 B; outside.txt (50,000 B) never.
assert_contains "$out" "Estimate detail: 214912 bytes to send" "10w: an escaping file_path or symlink reads nothing outside the workspaces"
out="$(cat "${SW_W2_R}/out")"
# root_path ".../ws/.." resolves outside: 2 x ((400+3200) + (100+10+24) + (10+24) + (401+3200)) = 14,738 B.
assert_contains "$out" "Estimate detail: 14738 bytes to send" "10w: a root_path resolving outside the workspaces reads nothing"

# 10x. A project with no root_path is still estimated and healed.
rc="$(cat "${SW_X_R}/rc")"
out="$(cat "${SW_X_R}/out")"
assert_eq "$rc" "0" "10x: a rebuild with a root-less project completes"
assert_contains "$(cat "${SW_X_S}/heals")" "proj-2" "10x: the root-less project is healed"
assert_eq "$(sort -u "${SW_X_S}/heals" | wc -l | tr -d ' ')" "3" "10x: no project is dropped"
# proj-2 counts its summaries + metadata only: 2 x 107,384 + 7,369 = 222,137 B
assert_contains "$out" "Estimate detail: 222137 bytes to send" "10x: the root-less project is estimated from its summaries"

# 10y. Bytes, not characters, in a UTF-8 locale; a file that shrank keeps the lines it still has.
out="$(cat "${SW_Y1_R}/out")"
assert_contains "$out" "Estimate detail: 214838 bytes to send" "10y: a UTF-8 line counts its bytes ((8+1) + 2 + 1 B text + 23 B context)"
out="$(cat "${SW_Y2_R}/out")"
assert_contains "$out" "Estimate detail: 214768 bytes to send" "10y: a span past the end of a shrunk file still counts the lines left"

# 10z. With no chunk rows the estimate's path map is empty: other rows still count,
#      and a page that fails on the first project still fails the estimate.
out="$(cat "${SW_Z1_R}/out")"
assert_contains "$out" "Estimate detail: 14402 bytes to send" "10z: agent-only memories are counted (2 x ((400+3200) + (401+3200)) B)"
sw_setup 2
before="$(sw_env_sum)"
set +e
out="$(STUB_SW_MEM_FAIL=proj-1 sw_run --switch-embedding-provider --fold-ollama-url http://ollama.test:11434 --yes </dev/null)"; rc=$?
set -e
assert_eq "$rc" "1" "10z: a failure on the first project fails the estimate (never 0 tokens)"
assert_contains "$out" "could not estimate the rebuild" "10z: the failure says so"
assert_not_contains "$(cat "${SW_STATE}/api.log")" "DELETE" "10z: no provider is removed"
assert_eq "$(sw_env_sum)" "$before" "10z: .env is unchanged"

# 10aa. Rows deferred by Fold's heal: read from GET /projects/<id>/status -> heal.result
#       after heals and any queued follow-up reindex finish; reported per project with the
#       exact force-reindex command; never run automatically; silent when deferred == 0.
sw_setup 2
out="$(STUB_SW_ADMIN_API_KEY="" STUB_SW_FOLD_TOKEN="$SW_TOKEN" sw_run --rebuild-embeddings --yes </dev/null)"
assert_not_contains "$out" "couldn't be rebuilt" "10aa: silent when no project has deferred rows"
assert_contains "$(cat "${SW_STATE}/api.log")" "GET /projects/proj-1/status" "10aa: reads GET /projects/<id>/status after heals (including FOLD_TOKEN-only env)"

sw_setup 5
set +e
out="$(STUB_SW_DEFERRED="proj-2:12:3:Docs,proj-5:1:1:Notes" STUB_SW_REINDEX_POLLS=1 \
  sw_run --switch-embedding-provider --fold-ollama-url http://ollama.test:11434 --yes </dev/null)"; rc=$?
set -e
assert_eq "$rc" "0" "10aa: switch with deferred rows still completes"
assert_contains "$out" "Waiting for Fold's follow-up reindex on 2 project(s) (13 rows in 4 files are being re-indexed)..." "10aa: waits for Fold's queued follow-up reindex and names rows/files being re-indexed"
assert_eq "$(grep -c '^GET /projects/proj-2/jobs?job_type=reindex_repo&status=active&limit=100$' "${SW_STATE}/api.log")" "2" "10aa: polls proj-2 /jobs until its queued reindex_repo completes"
assert_eq "$(grep -c '^POST /projects/proj-2/heal$' "${SW_STATE}/api.log")" "2" "10aa: runs second heal on proj-2 after follow-up reindex finishes"
assert_eq "$(grep -c '^POST /projects/proj-1/heal$' "${SW_STATE}/api.log")" "1" "10aa: does not re-heal projects with no deferred rows"
assert_eq "$(grep -c '^GET /projects/proj-1/status$' "${SW_STATE}/api.log")" "1" "10aa: does not re-poll projects with no deferred rows"
assert_contains "$out" "Project Docs (proj-2): 12 rows in 3 files couldn't be rebuilt; search won't find them until those files change." "10aa: reports plural deferred rows and files still deferred after second heal"
assert_contains "$out" "Project Notes (proj-5): 1 row in 1 file couldn't be rebuilt; search won't find it until that file changes." "10aa: reports singular deferred row and file still deferred after second heal"
assert_contains "$out" "A full rebuild of this project fixes it, but re-summarises every file and spends LLM tokens as well as embeddings." "10aa: warns that a full rebuild re-summarises every file and spends LLM tokens"
assert_contains "$out" 'To run a full rebuild (POST /projects/proj-2/reindex with {"force":true}):' "10aa: names Fold's force-reindex endpoint for proj-2"
assert_contains "$out" 'To run a full rebuild (POST /projects/proj-5/reindex with {"force":true}):' "10aa: names Fold's force-reindex endpoint for proj-5"
assert_not_contains "$out" "Project proj-1:" "10aa: does not report projects with deferred == 0"
assert_not_contains "$(cat "${SW_STATE}/api.log")" "/reindex" "10aa: never runs the forced rebuild automatically"
# Verify the printed force-reindex command itself works when run by a user (including FOLD_TOKEN-only env).
printed_cmd="$(grep 'docker compose exec -T fold' <<< "$out" | grep 'sh proj-2$' | head -n 1 | sed 's/^[[:space:]]*//')"
assert_contains "$printed_cmd" "projects/\$1/reindex" "10aa: printed command targets the project reindex endpoint"
set +e
cmd_out="$(PATH="${SW_BIN}:$PATH" STUB_SW_STATE="$SW_STATE" STUB_SW_FOLD_BIN="$SW_FOLD_BIN" STUB_SW_TOKEN="$SW_TOKEN" STUB_SW_ADMIN_API_KEY="" STUB_SW_FOLD_TOKEN="$SW_TOKEN" bash -c "$printed_cmd" 2>&1)"; cmd_rc=$?
set -e
assert_eq "$cmd_rc" "0" "10aa: the printed force-reindex command runs cleanly"
assert_contains "$(cat "${SW_STATE}/api.log")" 'POST /projects/proj-2/reindex {"force":true}' "10aa: the printed command posts force:true to Fold"
assert_not_contains "$cmd_out" "$SW_TOKEN" "10aa: running the printed command never prints the token"
assert_not_contains "$(cat "${SW_STATE}/api.log")" "ARGV AUTH" "10aa: the printed command keeps Fold's token off curl's argv"

# Deferred rows cleared by Fold's follow-up reindex (changed files): second heal sees
# deferred == 0, so no "couldn't be rebuilt" line and no force-rebuild command are printed.
sw_setup 2
set +e
out="$(STUB_SW_DEFERRED="proj-2:2:1:Docs" STUB_SW_DEFERRED_AFTER="proj-2:0:0:Docs" STUB_SW_REINDEX_POLLS=1 \
  sw_run --rebuild-embeddings --yes </dev/null)"; rc=$?
set -e
assert_eq "$rc" "0" "10aa: cleared deferred rows finish cleanly"
assert_contains "$out" "Waiting for Fold's follow-up reindex on 1 project(s) (2 rows in 1 file are being re-indexed)..." "10aa: wait line reports changed-file rows being re-indexed"
assert_eq "$(grep -c '^POST /projects/proj-2/heal$' "${SW_STATE}/api.log")" "2" "10aa: second heal runs after reindex finishes to verify clearance"
assert_not_contains "$out" "couldn't be rebuilt" "10aa: no couldn't-be-rebuilt line when follow-up reindex cleared the rows"
assert_not_contains "$out" "To run a full rebuild" "10aa: no force-rebuild command when follow-up reindex cleared the rows"

# Mixed: proj-2's changed file is cleared by follow-up reindex; proj-5's older-chunker
# row remains deferred after the second heal and gets the line and force command.
sw_setup 5
set +e
out="$(STUB_SW_DEFERRED="proj-2:2:1:Docs,proj-5:1:1:Notes" STUB_SW_DEFERRED_AFTER="proj-2:0:0:Docs" STUB_SW_REINDEX_POLLS=1 \
  sw_run --rebuild-embeddings --yes </dev/null)"; rc=$?
set -e
assert_eq "$rc" "0" "10aa: mixed cleared and remaining deferred rows finish cleanly"
assert_not_contains "$out" "Project Docs (proj-2)" "10aa: cleared project is omitted from deferred report"
assert_contains "$out" "Project Notes (proj-5): 1 row in 1 file couldn't be rebuilt; search won't find it until that file changes." "10aa: remaining deferred project is reported"
assert_contains "$out" 'To run a full rebuild (POST /projects/proj-5/reindex with {"force":true}):' "10aa: force command printed only for remaining project"
assert_not_contains "$out" "POST /projects/proj-2/reindex" "10aa: no force command for cleared project"

# Same readback on --rebuild-embeddings (also checks project name equal to id).
sw_setup 3
out="$(STUB_SW_DEFERRED="proj-3:4:2:proj-3" sw_run --rebuild-embeddings --yes </dev/null)"
assert_contains "$out" "Project proj-3: 4 rows in 2 files couldn't be rebuilt; search won't find them until those files change." "10aa: --rebuild-embeddings also reports deferred rows without duplicating id"
assert_not_contains "$(cat "${SW_STATE}/api.log")" "/reindex" "10aa: --rebuild-embeddings never runs the forced rebuild automatically"

# Run the four 10aa deadline subtests in parallel with isolated dirs/state so the
# real-time deadline waits overlap cleanly. Bash's integer $SECONDS truncates
# time(NULL), so ARC_REBUILD_TIMEOUT_S=N guarantees only (N - 1) full seconds
# before `SECONDS >= deadline`; SW_DL4 uses 3 s (>= 2 s guaranteed) so it always
# reaches and starts the second heal before the deadline expires and cancels it.
SW_DL1_R="${WORK_ROOT}/sw-10aa-dl1"; SW_DL1_S="${SW_DL1_R}/state"; sw_setup_dir "$SW_DL1_R" "$SW_DL1_S" 2
SW_DL2_R="${WORK_ROOT}/sw-10aa-dl2"; SW_DL2_S="${SW_DL2_R}/state"; sw_setup_dir "$SW_DL2_R" "$SW_DL2_S" 2
SW_DL3_R="${WORK_ROOT}/sw-10aa-dl3"; SW_DL3_S="${SW_DL3_R}/state"; sw_setup_dir "$SW_DL3_R" "$SW_DL3_S" 2
SW_DL4_R="${WORK_ROOT}/sw-10aa-dl4"; SW_DL4_S="${SW_DL4_R}/state"; sw_setup_dir "$SW_DL4_R" "$SW_DL4_S" 2

(
  t0=$SECONDS; rc=0
  STUB_SW_DEFERRED="proj-2:9:2:Docs" STUB_SW_REINDEX_POLLS=99 STUB_SW_STATUS_FAIL_AFTER_FIRST=1 \
    ARC_REBUILD_TIMEOUT_S=2 ARC_REBUILD_POLL_S=10 sw_run_dir "$SW_DL1_R" "$SW_DL1_S" --rebuild-embeddings --yes </dev/null > "${SW_DL1_R}/out" || rc=$?
  printf '%s' "$rc" > "${SW_DL1_R}/rc"
  printf '%s' "$((SECONDS - t0))" > "${SW_DL1_R}/elapsed"
) & pid_dl1=$!

( STUB_SW_DEFERRED="proj-2:9:2:Docs" STUB_SW_REINDEX_POLLS=99 ARC_REBUILD_TIMEOUT_S=0 \
    sw_run_dir "$SW_DL2_R" "$SW_DL2_S" --rebuild-embeddings --yes </dev/null > "${SW_DL2_R}/out" || true ) & pid_dl2=$!

( STUB_SW_DEFERRED="proj-2:4:1:Docs" STUB_SW_REINDEX_POLLS=0 ARC_REBUILD_TIMEOUT_S=0 \
    sw_run_dir "$SW_DL3_R" "$SW_DL3_S" --rebuild-embeddings --yes </dev/null > "${SW_DL3_R}/out" || true ) & pid_dl3=$!

( STUB_SW_DEFERRED="proj-2:4:1:Docs" STUB_SW_REINDEX_POLLS=0 STUB_SW_JOB2_STATUS=running \
    ARC_REBUILD_TIMEOUT_S=3 ARC_REBUILD_POLL_S=10 sw_run_dir "$SW_DL4_R" "$SW_DL4_S" --rebuild-embeddings --yes </dev/null > "${SW_DL4_R}/out" || true ) & pid_dl4=$!

wait "$pid_dl1" || true
wait "$pid_dl2" || true
wait "$pid_dl3" || true
wait "$pid_dl4" || true

# Wait loop hitting deadline (and transient /jobs failure on retry): never hangs,
# caps sleep to remaining deadline, says rows are being re-indexed, and prints no
# couldn't-be-rebuilt line or force-rebuild command.
rc="$(cat "${SW_DL1_R}/rc")"
elapsed="$(cat "${SW_DL1_R}/elapsed")"
out="$(cat "${SW_DL1_R}/out")"
assert_eq "$rc" "0" "10aa: deadline during follow-up reindex still finishes cleanly"
assert_contains "$out" "Waiting for Fold's follow-up reindex on 1 project(s) (9 rows in 2 files are being re-indexed)..." "10aa: prints wait line when deadline has time left"
assert_eq "$(grep -c '^GET /projects/proj-2/jobs?job_type=reindex_repo&status=active&limit=100$' "${SW_DL1_S}/api.log")" "2" "10aa: retried /jobs poll once before deadline without a post-deadline poll"
assert_eq "$(grep -c '^POST /projects/proj-2/heal$' "${SW_DL1_S}/api.log")" "1" "10aa: does not run second heal while reindex_repo is still active"
assert_contains "$out" "Note: Fold's follow-up reindex is still running on 1 project(s)." "10aa: prints still-running note on deadline expiry"
assert_contains "$out" "Project Docs (proj-2): 9 rows in 2 files are being re-indexed." "10aa: says rows are being re-indexed on deadline/transient failure"
assert_not_contains "$out" "couldn't be rebuilt" "10aa: never says couldn't be rebuilt while reindex is still running"
assert_not_contains "$out" "To run a full rebuild" "10aa: never prints force-rebuild command while reindex is still running"
if (( elapsed < 8 )); then
  pass "10aa: wait loop caps sleep to remaining deadline (${elapsed}s < 10s poll)"
else
  fail "10aa: wait loop did not cap sleep (${elapsed}s >= 8s)"
fi

# When deadline is already reached before the wait loop starts, skip "Waiting..." and
# report rows as still being re-indexed without an extra poll or force command.
out="$(cat "${SW_DL2_R}/out")"
assert_not_contains "$out" "Waiting for Fold's follow-up reindex" "10aa: skips Waiting line when deadline is already reached"
assert_eq "$(grep -c '^GET /projects/proj-2/jobs?job_type=reindex_repo&status=active&limit=100$' "${SW_DL2_S}/api.log")" "1" "10aa: makes no post-deadline /jobs poll"
assert_contains "$out" "Note: Fold's follow-up reindex is still running on 1 project(s)." "10aa: prints still-running note when deadline was already reached"
assert_contains "$out" "Project Docs (proj-2): 9 rows in 2 files are being re-indexed." "10aa: reports rows as being re-indexed when deadline was already reached"
assert_not_contains "$out" "couldn't be rebuilt" "10aa: no couldn't-be-rebuilt when deadline was already reached"
assert_not_contains "$out" "To run a full rebuild" "10aa: no force-rebuild command when deadline was already reached"

# Deadline already reached when reindex is done: must NOT queue a second heal, and
# reports "still being checked or re-indexed" (not "follow-up reindex is still running").
out="$(cat "${SW_DL3_R}/out")"
assert_eq "$(grep -c '^POST /projects/proj-2/heal$' "${SW_DL3_S}/api.log")" "1" "10aa: skips second heal when deadline has already passed"
assert_contains "$out" "Project Docs (proj-2): 4 rows in 1 file are still being checked or re-indexed." "10aa: reports still being checked or re-indexed when second heal is skipped at deadline"
assert_not_contains "$out" "follow-up reindex is still running" "10aa: does not say follow-up reindex is still running when second heal was skipped"
assert_not_contains "$out" "To run a full rebuild" "10aa: no force-rebuild command when second heal was skipped"

# Second heal timing out: cancels open second heal job and reports "still being
# checked or re-indexed" (not "follow-up reindex is still running").
out="$(cat "${SW_DL4_R}/out")"
assert_eq "$(grep -c '^POST /status/jobs/job2-proj-2/cancel$' "${SW_DL4_S}/api.log")" "1" "10aa: cancels a timed-out second heal job"
assert_contains "$out" "Project Docs (proj-2): 4 rows in 1 file are still being checked or re-indexed." "10aa: timed-out second heal says still being checked or re-indexed"
assert_not_contains "$out" "follow-up reindex is still running" "10aa: timed-out second heal does not blame follow-up reindex"
assert_not_contains "$out" "To run a full rebuild" "10aa: timed-out second heal prints no force-rebuild command"

# shell_quote_arg (default bash and compat32 / Bash 3.2) and printed command quoting
# for project IDs with apostrophes, shell metacharacters, spaces, and glob chars.
sq_check_mode() {
  local mode="$1" sample quoted roundtrip
  for sample in "proj-2" "o'reilly" "a';echo PWNED;#" "proj with spaces" "proj[1]{2}"; do
    quoted="$(bash -c '
      if [[ "$1" == "compat32" ]]; then shopt -s compat32; fi
      # shellcheck disable=SC1090
      source <(sed -e "s/^main \"\\\$@\"\$//" "$2")
      shell_quote_arg "$3"
    ' _ "$mode" "${DEPLOY_DIR}/upgrade.sh" "$sample")"
    roundtrip="$(sh -c "printf '%s' $quoted")"
    assert_eq "$roundtrip" "$sample" "10aa: shell_quote_arg ($mode) round-trips [$sample]"
  done
}
sq_check_mode "default"
if bash -c 'shopt -s compat32' 2>/dev/null; then
  sq_check_mode "compat32"
fi
# Verify printed command uses curl -g and passes hostile id + spaced id verbatim.
pout="$(bash -c '
  source <(sed -e "s/^main \"\\\$@\"\$//" "$1")
  sep=$'\''\x1f'\''
  REBUILD_REINDEXING_ROWS=()
  REBUILD_DEFERRED_ROWS=(
    "7${sep}2${sep}a'\'';echo PWNED;#${sep}My \"Docs\" \\ v1"
    "3${sep}1${sep}proj with spaces${sep}Team [A]"
  )
  print_deferred_heals
' _ "${DEPLOY_DIR}/upgrade.sh")"
assert_contains "$pout" 'Project My "Docs" \ v1 (a'\'';echo PWNED;#): 7 rows in 2 files' "10aa: preserves spaces, escaped quotes and backslashes in label and id"
assert_contains "$pout" 'Project Team [A] (proj with spaces): 3 rows in 1 file' "10aa: preserves spaces in project id and brackets in name"
assert_contains "$pout" "curl -fsS -g -K -" "10aa: printed command passes -g (--globoff) to curl"
hostile_cmd="$(grep 'docker compose exec -T fold' <<< "$pout" | head -n 1 | sed 's/^[[:space:]]*//')"
# Run the printed command in a real sh with a stub docker that prints the final project-id arg.
mkdir -p "${SW_ROOT}/qbin"
cat > "${SW_ROOT}/qbin/docker" <<'QBIN'
#!/bin/sh
shift 8
printf 'ARG1=%s\n' "$1"
QBIN
chmod +x "${SW_ROOT}/qbin/docker"
dummy_out="$(PATH="${SW_ROOT}/qbin:$PATH" sh -c "$hostile_cmd" 2>&1)"
assert_eq "$dummy_out" "ARG1=a';echo PWNED;#" "10aa: hostile id in printed command never executes injected shell"

# FOLD_AWK_HEAL_STATUS: inline escape handling, ENVIRON pid with backslashes/spaces,
# US delimiter, and fail-soft shapes on both awk and mawk (when installed).
awk_status_check() {
  local awk_bin="$1" sep=$'\x1f' got
  # shellcheck disable=SC1090
  source <(sed -n "/^FOLD_AWK_HEAL_STATUS=/,/^}'\$/p" "${DEPLOY_DIR}/upgrade.sh")
  got="$(printf '%s' '{"project":{"id":"proj with space","name":"My \"Docs\" \\ v1"},"indexing":{"in_progress":false},"recent_jobs":[{"id":"j1","job_type":"reindex_repo","status":"completed"}],"heal":{"result":{"rows_missing":20,"reembedded":8,"deferred":12,"files_deferred":3,"failed":0}}}' \
    | FOLD_PID="proj with space" "$awk_bin" "$FOLD_AWK_HEAL_STATUS")"
  assert_eq "$got" "0${sep}12${sep}3${sep}proj with space${sep}My \"Docs\" \\ v1" "10aa ($awk_bin): unescapes quotes/backslashes in project.name and preserves spaces in pid"
  got="$(printf '%s' '{"meta":{"nested":[1,{"heal":{"result":{"deferred":999}}}]},"project":{"description":"{\"heal\":{\"result\":{\"deferred\":88}}}"},"recent_jobs":[{"id":"j2","note":"escaped \"}\" brace","job_type":"reindex_repo","status":"pending"}],"heal":{"result":{"deferred":2,"files_deferred":1}}}' \
    | FOLD_PID='p\n\t\\id' "$awk_bin" "$FOLD_AWK_HEAL_STATUS")"
  assert_eq "$got" "1${sep}2${sep}1${sep}p\\n\\t\\\\id${sep}" "10aa ($awk_bin): ignores nested/string-embedded heal and passes backslashes in pid via ENVIRON"
  got="$(printf '%s' '{"project":{"id":"p1","name":"Ok"},"heal":null}' | FOLD_PID="p1" "$awk_bin" "$FOLD_AWK_HEAL_STATUS")"
  assert_eq "$got" "0${sep}0${sep}0${sep}p1${sep}Ok" "10aa ($awk_bin): fail-soft on heal: null"
  got="$(printf '%s' '{"project":{"id":"p1","name":"Ok"},"heal":{"status":"completed","result":null}}' | FOLD_PID="p1" "$awk_bin" "$FOLD_AWK_HEAL_STATUS")"
  assert_eq "$got" "0${sep}0${sep}0${sep}p1${sep}Ok" "10aa ($awk_bin): fail-soft on heal.result: null"
  got="$(printf '%s' '{"project":{"id":"p1"}}' | FOLD_PID="p1" "$awk_bin" "$FOLD_AWK_HEAL_STATUS")"
  assert_eq "$got" "0${sep}0${sep}0${sep}p1${sep}" "10aa ($awk_bin): fail-soft on missing heal and missing project.name"
}
awk_status_check awk
if command -v mawk >/dev/null 2>&1; then
  awk_status_check mawk
fi

# 10ab. fold_heal_is_capped: with FOLD_HEAL_CAP_SINCE=0.6.3-practice.5, plain 0.6.3 and
#       later releases plus 0.6.3-practice.5 itself are capped (rc 0); practice.4 and
#       rc.1 are uncapped (rc 1).
fold_heal_cap_rc() {
  local rc=0
  bash -c '
    source <(sed -e "s/^main \"\\\$@\"\$//" "$1")
    FOLD_HEAL_CAP_SINCE="0.6.3-practice.5"
    rc=0
    fold_heal_is_capped "$2" || rc=$?
    exit "$rc"
  ' _ "${DEPLOY_DIR}/upgrade.sh" "$1" || rc=$?
  printf '%s' "$rc"
}
for ver in 0.6.3 0.6.4 0.6.3-practice.5; do
  assert_eq "$(fold_heal_cap_rc "$ver")" "0" "10ab: heal-cap version check: ${ver} is capped"
done
for ver in 0.6.3-practice.4 0.6.3-rc.1; do
  assert_eq "$(fold_heal_cap_rc "$ver")" "1" "10ab: heal-cap version check: ${ver} is uncapped"
done

# 10ac. extract_image_tag and installed_fold_version handle digest-pinned images and
#       registry ports without mistaking a sha256 digest or port/repo for a tag.
img_tag_got() {
  bash -c '
    source <(sed -e "s/^main \"\\\$@\"\$//" "$1")
    extract_image_tag "$2"
  ' _ "${DEPLOY_DIR}/upgrade.sh" "$1"
}
assert_eq "$(img_tag_got "ghcr.io/1p-dev/fold-community-staging:0.6.3-practice.5@sha256:abcdef0123456789")" "0.6.3-practice.5" "10ac: extract_image_tag strips @sha256 digest after tag"
assert_eq "$(img_tag_got "repo@sha256:abcdef0123456789")" "" "10ac: extract_image_tag returns empty for digest-only image"
assert_eq "$(img_tag_got "host:5000/repo:1.2.3")" "1.2.3" "10ac: extract_image_tag reads tag with registry port"
assert_eq "$(img_tag_got "host:5000/repo")" "" "10ac: extract_image_tag ignores registry port when untagged"
assert_eq "$(img_tag_got "host:5000/repo@sha256:abcdef0123456789")" "" "10ac: extract_image_tag ignores registry port on digest-only image"
assert_eq "$(img_tag_got "repo:0.6.3")" "0.6.3" "10ac: extract_image_tag reads plain repo:tag"
DIGEST_ENV_DIR="${WORK_ROOT}/digest-fold-env"
mkdir -p "$DIGEST_ENV_DIR"
printf 'FOLD_IMAGE=ghcr.io/1p-dev/fold-community-staging:0.6.3-practice.5@sha256:abcdef0123456789\n' > "${DIGEST_ENV_DIR}/.env"
digest_ver="$(bash -c '
  source <(sed -e "s/^main \"\\\$@\"\$//" "$1")
  installed_fold_version "$2"
' _ "${DEPLOY_DIR}/upgrade.sh" "$DIGEST_ENV_DIR")"
assert_eq "$digest_ver" "0.6.3-practice.5" "10ac: installed_fold_version extracts tag from digest-pinned FOLD_IMAGE"
# Digest-only FOLD_IMAGE (no tag) must return empty (unknown/uncapped), NOT fall
# through to FOLD_VERSION or docker-compose.yml's default.
DIGEST_ONLY_DIR="${WORK_ROOT}/digest-only-fold-env"
mkdir -p "$DIGEST_ONLY_DIR"
printf 'FOLD_IMAGE=ghcr.io/1p-dev/fold-community@sha256:abcdef0123456789\nFOLD_VERSION=0.6.3-practice.5\n' > "${DIGEST_ONLY_DIR}/.env"
# shellcheck disable=SC2016  # literal compose YAML text
printf '      FOLD_VERSION: ${FOLD_VERSION:-0.6.3-practice.5}\n' > "${DIGEST_ONLY_DIR}/docker-compose.yml"
digest_only_ver="$(bash -c '
  source <(sed -e "s/^main \"\\\$@\"\$//" "$1")
  installed_fold_version "$2"
' _ "${DEPLOY_DIR}/upgrade.sh" "$DIGEST_ONLY_DIR")"
assert_eq "$digest_only_ver" "" "10ac: digest-only FOLD_IMAGE returns empty version (does not fall through to FOLD_VERSION or compose default)"
digest_only_capped="$(bash -c '
  source <(sed -e "s/^main \"\\\$@\"\$//" "$1")
  v="$(installed_fold_version "$2")"
  rc=0; fold_heal_is_capped "$v" || rc=$?; printf "%s" "$rc"
' _ "${DEPLOY_DIR}/upgrade.sh" "$DIGEST_ONLY_DIR")"
assert_eq "$digest_only_capped" "1" "10ac: digest-only FOLD_IMAGE counts as uncapped"

# 10ad-10ae. Rebuild estimate matches Fold's bounded_embedding_text + build_embedding_text
#            and fixed allowances for API-omitted metadata. Run the single-project cases
#            in parallel with isolated dirs, then assert sequentially.
SW_META_DIR="${WORK_ROOT}/sw-meta"
mkdir -p "$SW_META_DIR"
MAWK_FOLD_BIN=""
if command -v mawk >/dev/null 2>&1; then
  MAWK_FOLD_BIN="${SW_ROOT}/mawk-fold-bin"
  mkdir -p "$MAWK_FOLD_BIN"
  ln -sf "${SW_FOLD_BIN}/curl" "${MAWK_FOLD_BIN}/curl"
  ln -sf "$(command -v mawk)" "${MAWK_FOLD_BIN}/awk"
fi
META_PIDS=()
sw_meta_launch() {
  local key="$1" mode="$2" fold_ver="$3" fold_bin="${4:-$SW_FOLD_BIN}"
  local r="${SW_META_DIR}/${key}" s="${SW_META_DIR}/${key}/state"
  sw_setup_dir "$r" "$s" 1
  if [[ -n "$fold_ver" ]]; then
    printf 'FOLD_VERSION=%s\n' "$fold_ver" >> "${r}/inst/.env"
  fi
  ( STUB_SW_FOLD_BIN="$fold_bin" STUB_SW_META="$mode" sw_run_dir "$r" "$s" --rebuild-embeddings --yes --verbose </dev/null > "${r}/out" || true ) &
  META_PIDS+=("$!")
}
sw_meta_launch c_fit        fit        0.6.3-practice.5
sw_meta_launch c_drop       drop       0.6.3-practice.5
sw_meta_launch c_sum_over   sum_over   0.6.3-practice.5
sw_meta_launch c_huge       huge       0.6.3-practice.5
sw_meta_launch c_summary    summary    0.6.3-practice.5
sw_meta_launch c_summarycap summary_cap 0.6.3-practice.5
sw_meta_launch c_synth      synth      0.6.3-practice.5
sw_meta_launch c_all        all        0.6.3-practice.5
sw_meta_launch u_fit        fit        0.6.3-practice.4
sw_meta_launch u_drop       drop       0.6.3-practice.4
sw_meta_launch u_huge       huge       0.6.3-practice.4
sw_meta_launch u_all        all        0.6.3-practice.4
sw_meta_launch kw_multi     kw_multi   0.6.3-practice.5
sw_meta_launch kw_single    kw_single  0.6.3-practice.5
sw_meta_launch kw_cc1       kw_cc1     0.6.3-practice.5
sw_meta_launch agent_row    agent_row  0.6.3-practice.5
if [[ -n "$MAWK_FOLD_BIN" ]]; then
  sw_meta_launch m_all      all        0.6.3-practice.5 "$MAWK_FOLD_BIN"
  sw_meta_launch m_synth    synth      0.6.3-practice.5 "$MAWK_FOLD_BIN"
  sw_meta_launch m_kw_multi kw_multi   0.6.3-practice.5 "$MAWK_FOLD_BIN"
  sw_meta_launch m_agent    agent_row  0.6.3-practice.5 "$MAWK_FOLD_BIN"
fi
for p in "${META_PIDS[@]}"; do wait "$p" || true; done

# Capped (0.6.3-practice.5): monotonic upper bound — min(12288, span+1+2+sum) when
# sum+2 <= 12288, else min(12288, span+1); never under-counts when Fold slices mid-line.
assert_contains "$(cat "${SW_META_DIR}/c_fit/out")" "Estimate detail: 5257 bytes to send" "10ad: capped chunk+summary that fits (5001+2+200 + 22+11+11+10 = 5257 B)"
assert_contains "$(cat "${SW_META_DIR}/c_drop/out")" "Estimate detail: 12352 bytes to send" "10ad: capped chunk<=12288 where summary could fit uses monotonic bound min(12288, 12001+2+500)+64 = 12352 B"
assert_contains "$(cat "${SW_META_DIR}/c_sum_over/out")" "Estimate detail: 5055 bytes to send" "10ad: capped chunk whose summary alone exceeds cap uses min(12288, 5001)+54 = 5055 B"
assert_contains "$(cat "${SW_META_DIR}/c_huge/out")" "Estimate detail: 12344 bytes to send" "10ad: capped chunk>12288 cuts text at 12288 and keeps metadata (12288 + 23+6+10+17 = 12344 B)"
assert_contains "$(cat "${SW_META_DIR}/c_summary/out")" "Estimate detail: 234 bytes to send" "10ad: file-summary row adds synthesized Source file context + metadata (150 + 44+13+8+19 = 234 B)"
assert_contains "$(cat "${SW_META_DIR}/c_summarycap/out")" "Estimate detail: 12372 bytes to send" "10ad: oversized file-summary row caps stored content at 12288 and keeps metadata (12288 + 84 = 12372 B)"
assert_contains "$(cat "${SW_META_DIR}/c_synth/out")" "Estimate detail: 324 bytes to send" "10ad: multi-chunk file without API context synthesizes Chunk i of N and Source file contexts (45+45+234 = 324 B)"
assert_contains "$(cat "${SW_META_DIR}/c_all/out")" "Estimate detail: 30187 bytes to send" "10ad: capped combined total matches sum of all four rows (5257+12352+12344+234 = 30187 B)"
# Uncapped (0.6.3-practice.4): span+1 + (2+summary when non-empty) + metadata.
assert_contains "$(cat "${SW_META_DIR}/u_fit/out")" "Estimate detail: 5257 bytes to send" "10ad: uncapped fit row counts span+1+2+summary+metadata (5203 + 54 = 5257 B)"
assert_contains "$(cat "${SW_META_DIR}/u_drop/out")" "Estimate detail: 12567 bytes to send" "10ad: uncapped drop row keeps span+1+2+summary+metadata (12503 + 64 = 12567 B)"
assert_contains "$(cat "${SW_META_DIR}/u_huge/out")" "Estimate detail: 20359 bytes to send" "10ad: uncapped huge row keeps full span+1+2+summary+metadata (20303 + 56 = 20359 B)"
assert_contains "$(cat "${SW_META_DIR}/u_all/out")" "Estimate detail: 38417 bytes to send" "10ad: uncapped combined total matches sum of all four rows (5257+12567+20359+234 = 38417 B)"
# Also verify FOLD_AWK_ROWS + FOLD_AWK_SUM under mawk (as in Fold's debian:bookworm-slim container).
if [[ -n "$MAWK_FOLD_BIN" ]]; then
  assert_contains "$(cat "${SW_META_DIR}/m_all/out")" "Estimate detail: 30187 bytes to send" "10ad (mawk): capped combined total matches under mawk"
  assert_contains "$(cat "${SW_META_DIR}/m_synth/out")" "Estimate detail: 324 bytes to send" "10ad (mawk): synthesized multi-chunk total matches under mawk"
fi

# 10ae. Fixed allowances for API-omitted metadata: 512 B for multi-chunk file-summary
#       keywords (is_file_summary == true with chunk_count > 1), and 3200 B for agent
#       row context+keywords (source == "agent"); chunk rows and single-chunk files add 0.
assert_contains "$(cat "${SW_META_DIR}/kw_multi/out")" "Estimate detail: 823 bytes to send; per-row cap: 12288 bytes a row; Fold 0.6.3-practice.5; keywords estimated, ≤512 B per file summary; agent metadata estimated, ≤3200 B per agent row." "10ae: multi-chunk file summary adds 512 B allowance while its chunk rows add 0 (45+45+(221+512) = 823 B)"
assert_contains "$(cat "${SW_META_DIR}/kw_single/out")" "Estimate detail: 55 bytes to send" "10ae: single-chunk file adds 0 B keywords allowance ((12+2+10)+24+7 = 55 B)"
assert_contains "$(cat "${SW_META_DIR}/kw_cc1/out")" "Estimate detail: 221 bytes to send" "10ae: file summary with chunk_count 1 adds 0 B keywords allowance (150+44+8+19 = 221 B)"
assert_contains "$(cat "${SW_META_DIR}/agent_row/out")" "Estimate detail: 3323 bytes to send" "10ae: agent memory row adds 3200 B metadata allowance plus exact tags and title (100+12+11+3200 = 3323 B)"
if [[ -n "$MAWK_FOLD_BIN" ]]; then
  assert_contains "$(cat "${SW_META_DIR}/m_kw_multi/out")" "Estimate detail: 823 bytes to send" "10ae (mawk): multi-chunk file summary allowance matches under mawk"
  assert_contains "$(cat "${SW_META_DIR}/m_agent/out")" "Estimate detail: 3323 bytes to send" "10ae (mawk): agent row allowance matches under mawk"
fi

# The version upgrade's switch refusal now points at the switch.
assert_contains "$(cat "${DEPLOY_DIR}/upgrade.sh")" "To switch, run ./upgrade.sh --switch-embedding-provider with the new provider" "10k: the upgrade's switch refusal names --switch-embedding-provider"

# ============================================================================
# 11. Ctrl-C or TERM stops an upgrade or install (cleanup alone used to carry on)
# ============================================================================

echo "=== 11. Stopping an upgrade or install ==="

SIG_BIN="${WORK_ROOT}/sig-bin"
SIG_STATE="${WORK_ROOT}/sig-state"
make_docker_stub "$SIG_BIN" "$SIG_STATE"
# Install once into a template dir and copy per test (saves ~8 redundant install.sh runs).
SIG_TPL="${WORK_ROOT}/sig-tpl"
SIG_TPL_STATE="${WORK_ROOT}/sig-tpl-state"
mkdir -p "${SIG_TPL_STATE}/volumes/arc_player-one-home" "${SIG_TPL_STATE}/volumes/arc_player-one-state" "${SIG_TPL_STATE}/volumes/arc_fold-data" "${SIG_TPL_STATE}/volumes/arc_qdrant-data"
PATH="${SIG_BIN}:$PATH" STUB_DOCKER_STATE="$SIG_TPL_STATE" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --non-interactive --skip-smoke --version v4.1.0 --dir "$SIG_TPL" \
  --tarball-url "file://${TGZ_410}" --password-file "$PW_FILE" --no-voice "${PROV[@]}" >/dev/null 2>&1
sig_setup_into() {
  local dir="$1" state="$2"
  rm -rf "$dir" "$state"
  mkdir -p "${state}/volumes/arc_player-one-home" "${state}/volumes/arc_player-one-state" "${state}/volumes/arc_fold-data" "${state}/volumes/arc_qdrant-data"
  printf 'k\n' > "${state}/volumes/arc_player-one-home/keyring.json"
  printf 's\n' > "${state}/volumes/arc_player-one-state/vault.db"
  cp -a "$SIG_TPL" "$dir"
  : > "${state}/docker.log"
}
SIG_DIR="${WORK_ROOT}/sig-inst"
sig_setup() { sig_setup_into "$SIG_DIR" "$SIG_STATE"; }

# Starts a command in the background using an isolated state/output path, waits until
# its docker log shows $1, sends TERM, and writes its exit code to $4.
sig_run_and_term_into() {
  local marker="$1" state="$2" out_file="$3" rc_file="$4"
  shift 4
  env PATH="${SIG_BIN}:$PATH" STUB_DOCKER_STATE="$state" ARC_UPGRADE_SKIP_NOTES_API=1 \
    ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    "$@" > "$out_file" 2>&1 </dev/null &
  local pid=$! rc=0
  for _ in $(seq 1 300); do grep -q -- "$marker" "${state}/docker.log" 2>/dev/null && break; sleep 0.1; done
  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" || rc=$?
  printf '%s' "$rc" > "$rc_file"
}

# Run 11a-11e in parallel with completely isolated install/state directories.
SIG_DIR_11A="${WORK_ROOT}/sig-11a"; SIG_STATE_11A="${WORK_ROOT}/sig-11a-state"
SIG_DIR_11B="${WORK_ROOT}/sig-11b"; SIG_STATE_11B="${WORK_ROOT}/sig-11b-state"
SIG_DIR_11C="${WORK_ROOT}/sig-install"; SIG_STATE_11C="${WORK_ROOT}/sig-11c-state"
sig_setup_into "$SIG_DIR_11A" "$SIG_STATE_11A"
sig_setup_into "$SIG_DIR_11B" "$SIG_STATE_11B"
rm -rf "$SIG_DIR_11C" "$SIG_STATE_11C"; mkdir -p "$SIG_STATE_11C"; : > "${SIG_STATE_11C}/docker.log"
env_before_11a="$(sha256sum "${SIG_DIR_11A}/.env" | awk '{print $1}')"
env_before_11b="$(sha256sum "${SIG_DIR_11B}/.env" | awk '{print $1}')"

( STUB_COMPOSE_PULL_SLEEP=2 sig_run_and_term_into "pull" "$SIG_STATE_11A" "${SIG_STATE_11A}/out" "${SIG_STATE_11A}/rc" \
    "${SIG_DIR_11A}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_420}" ) &
pid_11a=$!

( STUB_RUN_SLEEP=2 STUB_PS_IDS="arc-gateway-1" sig_run_and_term_into "tar czf" "$SIG_STATE_11B" "${SIG_STATE_11B}/out" "${SIG_STATE_11B}/rc" \
    "${SIG_DIR_11B}/upgrade.sh" v4.2.0 --backup --backup-dir "${WORK_ROOT}/sig-bkp" --skip-smoke --tarball-url "file://${TGZ_420}" ) &
pid_11b=$!

( STUB_COMPOSE_PULL_SLEEP=2 sig_run_and_term_into "pull" "$SIG_STATE_11C" "${SIG_STATE_11C}/out" "${SIG_STATE_11C}/rc" \
    "${DEPLOY_DIR}/install.sh" --non-interactive --skip-smoke --version v4.1.0 \
    --dir "$SIG_DIR_11C" --tarball-url "file://${TGZ_410}" --password-file "$PW_FILE" --no-voice "${PROV[@]}" ) &
pid_11c=$!

pid_11d=""; pid_11d2=""; pid_11d3=""; pid_11e=""
if command -v python3 >/dev/null 2>&1; then
  pg_start() {
    python3 -I -c 'import os, signal, sys
signal.signal(signal.SIGINT, signal.SIG_DFL)
signal.signal(signal.SIGTERM, signal.SIG_DFL)
os.setsid()
os.execvp(sys.argv[1], sys.argv[1:])' "$@" &
  }
  SIG_DIR_11D="${WORK_ROOT}/sig-11d";   SIG_STATE_11D="${WORK_ROOT}/sig-11d-state"
  SIG_DIR_11D2="${WORK_ROOT}/sig-11d2"; SIG_STATE_11D2="${WORK_ROOT}/sig-11d2-state"
  SIG_DIR_11D3="${WORK_ROOT}/sig-11d3"; SIG_STATE_11D3="${WORK_ROOT}/sig-11d3-state"
  SIG_DIR_11E="${WORK_ROOT}/sig-11e";   SIG_STATE_11E="${WORK_ROOT}/sig-11e-state"
  sig_setup_into "$SIG_DIR_11D" "$SIG_STATE_11D"
  sig_setup_into "$SIG_DIR_11D2" "$SIG_STATE_11D2"
  sig_setup_into "$SIG_DIR_11D3" "$SIG_STATE_11D3"
  printf 'deadbeef1234_arc-gateway-1\n' > "${SIG_STATE_11D3}/created-ids"
  sig_setup_into "$SIG_DIR_11E" "$SIG_STATE_11E"

  (
    pg_start env PATH="${SIG_BIN}:$PATH" STUB_DOCKER_STATE="$SIG_STATE_11D" ARC_UPGRADE_SKIP_NOTES_API=1 STUB_COMPOSE_UP_SLEEP=1.2 \
      "${SIG_DIR_11D}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_420}" > "${SIG_STATE_11D}/out" 2>&1 </dev/null
    pid=$!; rc=0
    for _ in $(seq 1 300); do grep -q 'compose up -d' "${SIG_STATE_11D}/docker.log" 2>/dev/null && break; sleep 0.1; done
    sleep 0.2
    kill -INT -- "-$pid" 2>/dev/null || true
    wait "$pid" || rc=$?
    printf '%s' "$rc" > "${SIG_STATE_11D}/rc"
  ) &
  pid_11d=$!

  (
    pg_start env PATH="${SIG_BIN}:$PATH" STUB_DOCKER_STATE="$SIG_STATE_11D2" ARC_UPGRADE_SKIP_NOTES_API=1 \
      STUB_COMPOSE_UP_SLEEP=1.2 STUB_COMPOSE_UP_CATCH_SIGINT=1 \
      "${SIG_DIR_11D2}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_420}" > "${SIG_STATE_11D2}/out" 2>&1 </dev/null
    pid=$!; rc=0
    for _ in $(seq 1 300); do grep -q 'compose up -d' "${SIG_STATE_11D2}/docker.log" 2>/dev/null && break; sleep 0.1; done
    sleep 0.2
    kill -INT -- "-$pid" 2>/dev/null || true
    wait "$pid" || rc=$?
    printf '%s' "$rc" > "${SIG_STATE_11D2}/rc"
  ) &
  pid_11d2=$!

  (
    pg_start env PATH="${SIG_BIN}:$PATH" STUB_DOCKER_STATE="$SIG_STATE_11D3" ARC_UPGRADE_SKIP_NOTES_API=1 \
      STUB_COMPOSE_PS_CATCH_SIGINT=1 STUB_COMPOSE_PS_SLEEP=1.0 STUB_FAIL_IF_CREATED=1 \
      "${SIG_DIR_11D3}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_420}" > "${SIG_STATE_11D3}/out" 2>&1 </dev/null
    pid=$!; rc=0
    for _ in $(seq 1 300); do grep -q 'compose ps -a --status created -q' "${SIG_STATE_11D3}/docker.log" 2>/dev/null && break; sleep 0.1; done
    sleep 0.2
    kill -INT -- "-$pid" 2>/dev/null || true
    wait "$pid" || rc=$?
    printf '%s' "$rc" > "${SIG_STATE_11D3}/rc"
  ) &
  pid_11d3=$!

  (
    pg_start env PATH="${SIG_BIN}:$PATH" STUB_DOCKER_STATE="$SIG_STATE_11E" ARC_UPGRADE_SKIP_NOTES_API=1 SMOKE_TIMEOUT_S=30 SMOKE_CHECK_DOCKER=0 \
      "${SIG_DIR_11E}/upgrade.sh" v4.2.0 --no-backup --tarball-url "file://${TGZ_420}" > "${SIG_STATE_11E}/out" 2>&1 </dev/null
    pid=$!; rc=0
    for _ in $(seq 1 300); do grep -q 'up-done' "${SIG_STATE_11E}/docker.log" 2>/dev/null && break; sleep 0.1; done
    sleep 0.5
    kill -TERM -- "-$pid" 2>/dev/null || true
    wait "$pid" || rc=$?
    printf '%s' "$rc" > "${SIG_STATE_11E}/rc"
  ) &
  pid_11e=$!
fi

wait "$pid_11a" || true
wait "$pid_11b" || true
wait "$pid_11c" || true
if [[ -n "$pid_11d" ]]; then wait "$pid_11d" || true; fi
if [[ -n "$pid_11d2" ]]; then wait "$pid_11d2" || true; fi
if [[ -n "$pid_11d3" ]]; then wait "$pid_11d3" || true; fi
if [[ -n "$pid_11e" ]]; then wait "$pid_11e" || true; fi

# 11a. TERM during the image pull: exit 130, nothing replaced.
rc="$(cat "${SIG_STATE_11A}/rc")"
out="$(cat "${SIG_STATE_11A}/out")"
assert_eq "$rc" "130" "11a: TERM during the pull stops the upgrade"
assert_contains "$out" "Interrupted: nothing was replaced; Arc v4.1.0 is as it was." "11a: the stop says nothing was replaced"
assert_eq "$(sha256sum "${SIG_DIR_11A}/.env" | awk '{print $1}')" "$env_before_11a" "11a: .env is unchanged"
assert_not_contains "$(cat "${SIG_STATE_11A}/docker.log")" "compose up -d" "11a: no containers are recreated"
assert_eq "$(find "$SIG_DIR_11A" -maxdepth 1 -name '.env.pre-upgrade.*' | wc -l | tr -d ' ')" "0" "11a: the apply never started"

# 11b. TERM during the backup: exit 130, nothing replaced, the stopped stack started again.
rc="$(cat "${SIG_STATE_11B}/rc")"
out="$(cat "${SIG_STATE_11B}/out")"
assert_eq "$rc" "130" "11b: TERM during the backup stops the upgrade"
assert_contains "$out" "Interrupted during the backup: nothing was replaced, and Arc v4.1.0 was started again." "11b: the stop says the old stack was started again"
assert_eq "$(sha256sum "${SIG_DIR_11B}/.env" | awk '{print $1}')" "$env_before_11b" "11b: .env is unchanged"
dl="$(cat "${SIG_STATE_11B}/docker.log")"
stop_at="$(grep -n 'stop' <<< "$dl" | head -n 1 | cut -d: -f1)"
up_at="$(grep -n 'compose up -d' <<< "$dl" | tail -n 1 | cut -d: -f1)"
if [[ -n "$stop_at" && -n "$up_at" ]] && (( up_at > stop_at )); then
  pass "11b: the stack the backup stopped is started again"
else
  fail "11b: stack not restarted after the stop (stop=$stop_at up=$up_at)"
fi
assert_eq "$(find "${WORK_ROOT}/sig-bkp" -name '.incomplete' | wc -l | tr -d ' ')" "1" "11b: the unfinished backup stays marked incomplete"
assert_eq "$(find "$SIG_DIR_11B" -maxdepth 1 -name '.env.pre-upgrade.*' | wc -l | tr -d ' ')" "0" "11b: the apply never started"

# 11c. TERM during the install's pull: exit 130, nothing started.
rc="$(cat "${SIG_STATE_11C}/rc")"
assert_eq "$rc" "130" "11c: TERM during the install's pull stops the install"
assert_not_contains "$(cat "${SIG_STATE_11C}/docker.log")" "compose up -d" "11c: nothing is started"

# 11d-e. A terminal's Ctrl-C reaches the whole process group. Started in a session of
#        its own with INT and TERM at their defaults, as a terminal would start it.
if command -v python3 >/dev/null 2>&1; then
  # 11d. Ctrl-C (INT to the group) during the restart of the apply: the apply and
  #      restart finish, then it stops with 130 and says so.
  rc="$(cat "${SIG_STATE_11D}/rc")"
  out="$(cat "${SIG_STATE_11D}/out")"
  assert_eq "$rc" "130" "11d: Ctrl-C during the apply's restart ends with 130"
  assert_contains "$(cat "${SIG_STATE_11D}/docker.log")" "up-done" "11d: the restart is not killed part way"
  assert_contains "$(cat "${SIG_DIR_11D}/.env")" "ARC_VERSION=4.2.0" "11d: the apply is finished, not left half done"
  assert_contains "$out" "Interrupted: Arc v4.2.0 was already applied and started, so that step was finished" "11d: the stop says the new version is in place"
  assert_contains "$out" "Your previous .env was saved at: ${SIG_DIR_11D}/.env.pre-upgrade." "11d: interrupted after apply names the .env.pre-upgrade copy"
  assert_eq "$(find "$SIG_DIR_11D" -maxdepth 1 -name '.env.pre-upgrade.*' | wc -l | tr -d ' ')" "1" "11d: .env.pre-upgrade copy is kept when interrupted after apply"
  assert_not_contains "$out" "smoke check did not pass" "11d: no false upgrade-failed message"

  # 11d2. Ctrl-C (INT to the group) when docker compose installs its own SIGINT
  #       handler (Go's signal.Notify overrides inherited SIG_IGN): compose runs in
  #       its own process group, so it finishes cleanly and upgrade.sh exits 130.
  rc="$(cat "${SIG_STATE_11D2}/rc")"
  out="$(cat "${SIG_STATE_11D2}/out")"
  assert_eq "$rc" "130" "11d2: Ctrl-C with Go-style SIGINT handler in docker compose still ends with 130"
  assert_not_contains "$out" "compose-cancelled-by-sigint" "11d2: terminal SIGINT never reaches docker compose"
  assert_contains "$(cat "${SIG_STATE_11D2}/docker.log")" "up-done" "11d2: docker compose up -d finishes cleanly"
  assert_contains "$(cat "${SIG_DIR_11D2}/.env")" "ARC_VERSION=4.2.0" "11d2: .env has the new version"
  assert_contains "$out" "Interrupted: Arc v4.2.0 was already applied and started, so that step was finished" "11d2: prints the post-apply interrupted message"
  assert_not_contains "$out" "smoke check did not pass" "11d2: no false smoke-check failure"

  # 11d3. Ctrl-C during remove_created_containers (`docker compose ps -a --status created -q`):
  #       ps runs in its own process group too, so Go's SIGINT handler never aborts it
  #       and stuck Created containers are still removed before up -d.
  rc="$(cat "${SIG_STATE_11D3}/rc")"
  out="$(cat "${SIG_STATE_11D3}/out")"
  assert_eq "$rc" "130" "11d3: Ctrl-C during remove_created_containers still finishes apply and exits 130"
  assert_not_contains "$out" "ps-cancelled-by-sigint" "11d3: terminal SIGINT never reaches docker compose ps"
  assert_contains "$(cat "${SIG_STATE_11D3}/docker.log")" "rm -f deadbeef1234_arc-gateway-1" "11d3: stuck Created container is still removed"
  assert_contains "$(cat "${SIG_STATE_11D3}/docker.log")" "up-done" "11d3: docker compose up -d finishes cleanly after removal"
  assert_contains "$out" "Interrupted: Arc v4.2.0 was already applied and started, so that step was finished" "11d3: prints post-apply interrupted message"

  # 11e. TERM to the group during the smoke check after the apply: the new version is named.
  rc="$(cat "${SIG_STATE_11E}/rc")"
  out="$(cat "${SIG_STATE_11E}/out")"
  assert_eq "$rc" "130" "11e: TERM during the smoke check ends with 130"
  assert_contains "$out" "Interrupted: Arc v4.2.0 was already applied and started" "11e: the stop names the new version"
  assert_contains "$out" "Your previous .env was saved at: ${SIG_DIR_11E}/.env.pre-upgrade." "11e: interrupted during smoke check names the .env.pre-upgrade copy"
  assert_eq "$(find "$SIG_DIR_11E" -maxdepth 1 -name '.env.pre-upgrade.*' | wc -l | tr -d ' ')" "1" "11e: .env.pre-upgrade copy is kept when interrupted during smoke check"
  assert_not_contains "$out" "nothing was replaced" "11e: never the false nothing-was-replaced line"
else
  fail "python3 not available to start a process group for 11d-e"
fi

# 11f. Half-applied recovery: .env already names the target version, but containers are
#      stuck in Created. A plain re-run must NOT say "Nothing to do"; it removes the
#      stuck Created containers, brings the stack up, and runs the smoke check.
sig_setup
printf 'deadbeef1234_arc-gateway-1\ncafebabe5678_arc-ui-1\n' > "${SIG_STATE}/created-ids"
cat > "${SIG_DIR}/smoke-check.sh" <<'SMK'
#!/usr/bin/env bash
printf 'STUB_SMOKE_RAN\n'
exit 0
SMK
chmod +x "${SIG_DIR}/smoke-check.sh"
set +e
out="$(PATH="${SIG_BIN}:$PATH" STUB_DOCKER_STATE="$SIG_STATE" STUB_FAIL_IF_CREATED=1 \
  "${SIG_DIR}/upgrade.sh" v4.1.0 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "11f: plain re-run recovers a stack with containers stuck in Created"
assert_not_contains "$out" "Nothing to do" "11f: plain re-run does not say Nothing to do when stack is broken"
assert_contains "$(cat "${SIG_STATE}/docker.log")" "rm -f deadbeef1234_arc-gateway-1 cafebabe5678_arc-ui-1" "11f: removes stuck Created containers before up -d"
assert_contains "$(cat "${SIG_STATE}/docker.log")" "up-done" "11f: runs docker compose up -d to bring stack up"
assert_contains "$out" "STUB_SMOKE_RAN" "11f: runs the smoke check after bringing the stack up"
assert_eq "$(cat "${SIG_STATE}/created-ids" 2>/dev/null || true)" "" "11f: no containers remain stuck in Created"

# 11g. --force also recovers when a container is stuck in Created (avoids "has no
#      healthcheck configured" from the half-created container).
sig_setup
printf 'deadbeef1234_arc-gateway-1\n' > "${SIG_STATE}/created-ids"
set +e
out="$(PATH="${SIG_BIN}:$PATH" STUB_DOCKER_STATE="$SIG_STATE" STUB_FAIL_IF_CREATED=1 ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${SIG_DIR}/upgrade.sh" v4.1.0 --force --no-backup --skip-smoke --tarball-url "file://${TGZ_410}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "11g: --force recovers when a container is stuck in Created"
assert_not_contains "$out" "has no healthcheck configured" "11g: --force clears stuck Created container before recreate"
assert_contains "$(cat "${SIG_STATE}/docker.log")" "rm -f deadbeef1234_arc-gateway-1" "11g: --force removes stuck Created container"
assert_contains "$(cat "${SIG_STATE}/docker.log")" "up-done" "11g: --force finishes docker compose up -d"
rm -f "${SIG_STATE}/created-ids"

# 11f2. stack_is_healthy_for_noop also requires fold and qdrant to be running.
sig_setup
printf 'traefik running \nui running \ngateway running healthy\nsearch-indexer running \n' > "${SIG_STATE}/ps-no-fold"
cat > "${SIG_DIR}/smoke-check.sh" <<'SMK'
#!/usr/bin/env bash
printf 'STUB_SMOKE_RAN\n'
exit 0
SMK
chmod +x "${SIG_DIR}/smoke-check.sh"
set +e
out="$(PATH="${SIG_BIN}:$PATH" STUB_DOCKER_STATE="$SIG_STATE" STUB_PS_STATUS_FILE="${SIG_STATE}/ps-no-fold" \
  "${SIG_DIR}/upgrade.sh" v4.1.0 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "11f2: plain re-run recovers when fold/qdrant are missing from running services"
assert_not_contains "$out" "Nothing to do" "11f2: does not say Nothing to do when fold/qdrant are missing"
assert_contains "$(cat "${SIG_STATE}/docker.log")" "up-done" "11f2: runs docker compose up -d when fold/qdrant are missing"
rm -f "${SIG_STATE}/ps-no-fold"

# 11h. run_in_own_pgrp does not hang on SIGTTOU when controlling tty has stty tostop.
if command -v python3 >/dev/null 2>&1; then
  set +e
  ttou_out="$(python3 -I - "${DEPLOY_DIR}/upgrade.sh" <<'PY' 2>&1
import fcntl, os, pty, select, subprocess, sys, termios, time
upg = sys.argv[1]
master, slave = pty.openpty()
attrs = termios.tcgetattr(slave)
attrs[3] |= termios.TOSTOP
termios.tcsetattr(slave, termios.TCSANOW, attrs)
def child_setup():
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
cmd = [
    "bash", "-c",
    'source <(sed -e "s/^main \\"\\$@\\"\\$//" "$1"); '
    'run_in_own_pgrp /tmp python3 -I -c \'import sys; print("TTOU_WRITE_OK", flush=True)\'',
    "_", upg,
]
proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True, preexec_fn=child_setup)
os.close(slave)
buf = b""
deadline = time.monotonic() + 20.0
while time.monotonic() < deadline:
    r, _, _ = select.select([master], [], [], 0.2)
    if r:
        try:
            chunk = os.read(master, 4096)
            if not chunk:
                break
            buf += chunk
        except OSError:
            break
    if proc.poll() is not None and not r:
        break
try:
    proc.wait(timeout=max(0.5, deadline - time.monotonic()))
except subprocess.TimeoutExpired:
    proc.kill()
    proc.wait()
    os.close(master)
    print("HUNG_ON_SIGTTOU")
    sys.exit(1)
os.close(master)
sys.stdout.write(buf.decode("utf-8", "replace"))
sys.exit(proc.returncode)
PY
)"
  ttou_rc=$?
  set -e
  assert_eq "$ttou_rc" "0" "11h: run_in_own_pgrp completes without hanging under stty tostop"
  assert_contains "$ttou_out" "TTOU_WRITE_OK" "11h: background process group writes to tty cleanly with SIGTTOU ignored"
fi

# ============================================================================
# 13. Remote Docker endpoint refusal across install.sh, upgrade.sh, restore.sh
# ============================================================================

echo "=== 13. Remote Docker endpoint refusal ==="

RMD_BIN="${WORK_ROOT}/rmd-bin"
RMD_STATE="${WORK_ROOT}/rmd-state"
make_docker_stub "$RMD_BIN" "$RMD_STATE"

# --help lists --allow-remote-docker in all three scripts.
for script in install.sh upgrade.sh restore.sh; do
  help_out="$("${DEPLOY_DIR}/${script}" --help 2>&1)"
  assert_contains "$help_out" "--allow-remote-docker" "13a: ${script} --help lists --allow-remote-docker"
done

# Prepare an install dir and backup dir for upgrade.sh and restore.sh dry-run checks.
RMD_INST="${WORK_ROOT}/rmd-inst"
mkdir -p "${RMD_STATE}/volumes/arc_player-one-home/vault-keys" \
  "${RMD_STATE}/volumes/arc_player-one-state" \
  "${RMD_STATE}/volumes/arc_fold-data" \
  "${RMD_STATE}/volumes/arc_qdrant-data"
printf '{"key":"v1"}\n' > "${RMD_STATE}/volumes/arc_player-one-home/vault-keys/keyring.json"
printf 'db\n' > "${RMD_STATE}/volumes/arc_player-one-state/vault.db"
printf 'fold\n' > "${RMD_STATE}/volumes/arc_fold-data/fold.db"
printf 'qdrant\n' > "${RMD_STATE}/volumes/arc_qdrant-data/col.bin"

env -u DOCKER_HOST PATH="${RMD_BIN}:$PATH" STUB_DOCKER_STATE="$RMD_STATE" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --version v4.1.0 --dir "$RMD_INST" --tarball-url "file://${TGZ_410}" \
    --username "admin" --password-file "$PW_FILE" --url "http://localhost:8080" >/dev/null 2>&1

RMD_BKP_PARENT="${WORK_ROOT}/rmd-backups"
env -u DOCKER_HOST PATH="${RMD_BIN}:$PATH" STUB_DOCKER_STATE="$RMD_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${RMD_INST}/upgrade.sh" v4.2.0 --backup --backup-dir "$RMD_BKP_PARENT" --skip-smoke \
    --tarball-url "file://${TGZ_420}" >/dev/null 2>&1
RMD_BKP="$(find "$RMD_BKP_PARENT" -mindepth 1 -maxdepth 1 -type d | head -n 1)"

rmd_run_install() {
  local extra=("$@")
  local target_dir="${WORK_ROOT}/rmd-fresh-${RANDOM}"
  PATH="${RMD_BIN}:$PATH" STUB_DOCKER_STATE="$RMD_STATE" \
    ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    "${DEPLOY_DIR}/install.sh" --dry-run --non-interactive --install-docker --os linux --no-voice "${PROV[@]}" \
      --version v4.1.0 --dir "$target_dir" --tarball-url "file://${TGZ_410}" \
      --username "admin" --password-file "$PW_FILE" --url "http://localhost:8080" "${extra[@]}" 2>&1
}

rmd_run_upgrade() {
  local extra=("$@")
  PATH="${RMD_BIN}:$PATH" STUB_DOCKER_STATE="$RMD_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
    "${RMD_INST}/upgrade.sh" v4.2.0 --dry-run --no-backup --dir "$RMD_INST" \
      --tarball-url "file://${TGZ_420}" "${extra[@]}" 2>&1
}

rmd_run_restore() {
  local extra=("$@")
  PATH="${RMD_BIN}:$PATH" STUB_DOCKER_STATE="$RMD_STATE" \
    "${RMD_INST}/restore.sh" "$RMD_BKP" --dry-run --yes --dir "$RMD_INST" "${extra[@]}" 2>&1
}

# 13b. Local endpoints pass across all three scripts.
for ep in \
  "unix:///var/run/docker.sock" \
  "unix:///Users/test/.colima/default/docker.sock" \
  "npipe:////./pipe/docker_engine" \
  "tcp://127.0.0.1:2375" \
  "tcp://localhost:2375" \
  "tcp://[::1]:2375"; do
  set +e
  out="$(DOCKER_HOST="$ep" rmd_run_install)"; rc=$?
  set -e
  assert_eq "$rc" "0" "13b: install.sh allows local endpoint ${ep}"
  set +e
  out="$(DOCKER_HOST="$ep" rmd_run_upgrade)"; rc=$?
  set -e
  assert_eq "$rc" "0" "13b: upgrade.sh allows local endpoint ${ep}"
  set +e
  out="$(DOCKER_HOST="$ep" rmd_run_restore)"; rc=$?
  set -e
  assert_eq "$rc" "0" "13b: restore.sh allows local endpoint ${ep}"
done

# 13c. Remote DOCKER_HOST endpoints are refused without leaking credentials, and pass with --allow-remote-docker.
RMD_REMOTE_SPECS=(
  "ssh://user@host|ssh://host|user@"
  "ssh://alice:topsecret@prod.example.com:2222|ssh://prod.example.com|topsecret" # secret-scan-ok: fake test credential URL
  "tcp://10.0.0.5:2376|tcp://10.0.0.5|"
)
for spec in "${RMD_REMOTE_SPECS[@]}"; do
  IFS='|' read -r ep expected_safe forbidden_secret <<< "$spec"

  for kind in install upgrade restore; do
    set +e
    case "$kind" in
      install) out="$(DOCKER_HOST="$ep" rmd_run_install)"; rc=$? ;;
      upgrade) out="$(DOCKER_HOST="$ep" rmd_run_upgrade)"; rc=$? ;;
      restore) out="$(DOCKER_HOST="$ep" rmd_run_restore)"; rc=$? ;;
    esac
    set -e
    assert_eq "$rc" "1" "13c: ${kind}.sh refuses remote DOCKER_HOST ${ep}"
    assert_contains "$out" "$expected_safe" "13c: ${kind}.sh names safe endpoint ${expected_safe}"
    assert_contains "$out" "--allow-remote-docker" "13c: ${kind}.sh explains --allow-remote-docker"
    if [[ -n "$forbidden_secret" ]]; then
      assert_not_contains "$out" "$forbidden_secret" "13c: ${kind}.sh does not leak credentials from ${ep}"
    fi

    set +e
    case "$kind" in
      install) out="$(DOCKER_HOST="$ep" rmd_run_install --allow-remote-docker)"; rc=$? ;;
      upgrade) out="$(DOCKER_HOST="$ep" rmd_run_upgrade --allow-remote-docker)"; rc=$? ;;
      restore) out="$(DOCKER_HOST="$ep" rmd_run_restore --allow-remote-docker)"; rc=$? ;;
    esac
    set -e
    assert_eq "$rc" "0" "13c: ${kind}.sh allows ${ep} with --allow-remote-docker"
  done
done

# 13d. Remote Docker context endpoint (DOCKER_HOST unset) is refused, and passes with --allow-remote-docker.
for kind in install upgrade restore; do
  set +e
  case "$kind" in
    install) out="$(unset DOCKER_HOST; STUB_DOCKER_CONTEXT_HOST="ssh://ops@ctx-remote.example.com" rmd_run_install)"; rc=$? ;;
    upgrade) out="$(unset DOCKER_HOST; STUB_DOCKER_CONTEXT_HOST="ssh://ops@ctx-remote.example.com" rmd_run_upgrade)"; rc=$? ;;
    restore) out="$(unset DOCKER_HOST; STUB_DOCKER_CONTEXT_HOST="ssh://ops@ctx-remote.example.com" rmd_run_restore)"; rc=$? ;;
  esac
  set -e
  assert_eq "$rc" "1" "13d: ${kind}.sh refuses remote Docker context endpoint"
  assert_contains "$out" "ssh://ctx-remote.example.com" "13d: ${kind}.sh names safe context endpoint"
  assert_not_contains "$out" "ops@" "13d: ${kind}.sh strips user from context endpoint"
  assert_contains "$out" "--allow-remote-docker" "13d: ${kind}.sh explains --allow-remote-docker for remote context"

  set +e
  case "$kind" in
    install) out="$(unset DOCKER_HOST; STUB_DOCKER_CONTEXT_HOST="ssh://ops@ctx-remote.example.com" rmd_run_install --allow-remote-docker)"; rc=$? ;;
    upgrade) out="$(unset DOCKER_HOST; STUB_DOCKER_CONTEXT_HOST="ssh://ops@ctx-remote.example.com" rmd_run_upgrade --allow-remote-docker)"; rc=$? ;;
    restore) out="$(unset DOCKER_HOST; STUB_DOCKER_CONTEXT_HOST="ssh://ops@ctx-remote.example.com" rmd_run_restore --allow-remote-docker)"; rc=$? ;;
  esac
  set -e
  assert_eq "$rc" "0" "13d: ${kind}.sh allows remote Docker context with --allow-remote-docker"
done

# 13e. Refusal happens before install.sh creates the install directory.
RMD_UNTOUCHED="${WORK_ROOT}/rmd-never-created"
set +e
out="$(DOCKER_HOST="tcp://10.0.0.5:2376" PATH="${RMD_BIN}:$PATH" STUB_DOCKER_STATE="$RMD_STATE" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --version v4.1.0 --dir "$RMD_UNTOUCHED" --tarball-url "file://${TGZ_410}" \
    --username "admin" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "13e: install.sh refuses remote Docker on real run"
assert_eq "$([[ -e "$RMD_UNTOUCHED" ]] && echo exists || echo absent)" "absent" "13e: install.sh changes nothing on disk when remote Docker is refused"

# 13f. --allow-remote-docker forwarding across delegation hops:
#      install.sh --upgrade -> upgrade.sh, interactive install.sh -> upgrade.sh,
#      older installed upgrade.sh (without flag support), and upgrade.sh --restore -> restore.sh.
RMD_HOP_NEW="${WORK_ROOT}/rmd-hop-new"
mkdir -p "$RMD_HOP_NEW"
printf 'ARC_VERSION=4.1.0\n' > "${RMD_HOP_NEW}/.env"
cat > "${RMD_HOP_NEW}/upgrade.sh" <<'STUB'
#!/usr/bin/env bash
# supports --allow-remote-docker
printf '%s\n' "$@" > "${STUB_ARGV_OUT:?}"
exit 0
STUB
chmod +x "${RMD_HOP_NEW}/upgrade.sh"

# Hop 1: install.sh --upgrade -> upgrade.sh (new installed upgrade.sh)
RMD_ARGV_1="${WORK_ROOT}/rmd-argv-1.log"
set +e
out="$(DOCKER_HOST="ssh://user@host" PATH="${RMD_BIN}:$PATH" STUB_DOCKER_STATE="$RMD_STATE" \
  STUB_ARGV_OUT="$RMD_ARGV_1" ARC_INSTALL_OS_OVERRIDE=linux \
  "${DEPLOY_DIR}/install.sh" --upgrade v4.2.0 --dir "$RMD_HOP_NEW" --allow-remote-docker 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "13f: install.sh --upgrade delegates to upgrade.sh with --allow-remote-docker"
assert_contains "$(cat "$RMD_ARGV_1" 2>/dev/null || true)" "--allow-remote-docker" "13f: install.sh --upgrade forwards --allow-remote-docker to upgrade.sh argv"

# Hop 2: interactive install.sh newer-version prompt -> upgrade.sh (new installed upgrade.sh)
if command -v python3 >/dev/null 2>&1 && [[ -f "${WORK_ROOT}/pty-drive.py" ]]; then
  RMD_ARGV_2="${WORK_ROOT}/rmd-argv-2.log"
  rm -f "$RMD_ARGV_2"
  hop2_cmd="DOCKER_HOST='ssh://user@host' PATH='${RMD_BIN}:$PATH' STUB_DOCKER_STATE='${RMD_STATE}' STUB_ARGV_OUT='${RMD_ARGV_2}' ARC_INSTALL_OS_OVERRIDE=linux '${DEPLOY_DIR}/install.sh' --version v4.2.0 --dir '${RMD_HOP_NEW}' --allow-remote-docker"
  set +e
  out="$(python3 "${WORK_ROOT}/pty-drive.py" wait 5 '[["Run the upgrade now (a backup will be offered first)? [Y/n] ","y\n"]]' "$hop2_cmd" 2>&1)"
  rc=$?
  set -e
  assert_eq "$rc" "0" "13f2: interactive install.sh delegates to upgrade.sh with --allow-remote-docker"
  assert_contains "$(cat "$RMD_ARGV_2" 2>/dev/null || true)" "--allow-remote-docker" "13f2: interactive install.sh forwards --allow-remote-docker to upgrade.sh argv"
fi

# Older installed upgrade.sh that does NOT support --allow-remote-docker:
# must NOT receive the flag (would die with "Unknown option"), and prints a plain note.
RMD_HOP_OLD="${WORK_ROOT}/rmd-hop-old"
mkdir -p "$RMD_HOP_OLD"
printf 'ARC_VERSION=4.1.0\n' > "${RMD_HOP_OLD}/.env"
cat > "${RMD_HOP_OLD}/upgrade.sh" <<'STUB'
#!/usr/bin/env bash
for a in "$@"; do
  case "$a" in
    --allow-*)
      echo "Unknown option: $a" >&2
      exit 2
      ;;
  esac
done
printf '%s\n' "$@" > "${STUB_ARGV_OUT:?}"
exit 0
STUB
chmod +x "${RMD_HOP_OLD}/upgrade.sh"

RMD_ARGV_OLD1="${WORK_ROOT}/rmd-argv-old1.log"
set +e
out="$(DOCKER_HOST="ssh://user@host" PATH="${RMD_BIN}:$PATH" STUB_DOCKER_STATE="$RMD_STATE" \
  STUB_ARGV_OUT="$RMD_ARGV_OLD1" ARC_INSTALL_OS_OVERRIDE=linux \
  "${DEPLOY_DIR}/install.sh" --upgrade v4.2.0 --dir "$RMD_HOP_OLD" --allow-remote-docker 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "13f3: install.sh --upgrade succeeds against older upgrade.sh without --allow-remote-docker"
assert_not_contains "$(cat "$RMD_ARGV_OLD1" 2>/dev/null || true)" "--allow-remote-docker" "13f3: older upgrade.sh does not receive --allow-remote-docker"
assert_contains "$out" "remote-Docker check starts with the next upgrade" "13f3: install.sh --upgrade prints note when installed upgrade.sh lacks --allow-remote-docker"

if command -v python3 >/dev/null 2>&1 && [[ -f "${WORK_ROOT}/pty-drive.py" ]]; then
  RMD_ARGV_OLD2="${WORK_ROOT}/rmd-argv-old2.log"
  rm -f "$RMD_ARGV_OLD2"
  hop_old2_cmd="DOCKER_HOST='ssh://user@host' PATH='${RMD_BIN}:$PATH' STUB_DOCKER_STATE='${RMD_STATE}' STUB_ARGV_OUT='${RMD_ARGV_OLD2}' ARC_INSTALL_OS_OVERRIDE=linux '${DEPLOY_DIR}/install.sh' --version v4.2.0 --dir '${RMD_HOP_OLD}' --allow-remote-docker"
  set +e
  out="$(python3 "${WORK_ROOT}/pty-drive.py" wait 5 '[["Run the upgrade now (a backup will be offered first)? [Y/n] ","y\n"]]' "$hop_old2_cmd" 2>&1)"
  rc=$?
  set -e
  assert_eq "$rc" "0" "13f3: interactive install.sh succeeds against older upgrade.sh without --allow-remote-docker"
  assert_not_contains "$(cat "$RMD_ARGV_OLD2" 2>/dev/null || true)" "--allow-remote-docker" "13f3: older upgrade.sh does not receive --allow-remote-docker on interactive hop"
  assert_contains "$out" "remote-Docker check starts with the next upgrade" "13f3: interactive install.sh prints note when installed upgrade.sh lacks --allow-remote-docker"
fi

# Hop 3: upgrade.sh --restore -> restore.sh
RMD_HOP_RESTORE="${WORK_ROOT}/rmd-hop-restore"
RMD_HOP_BKP="${WORK_ROOT}/rmd-hop-bkp"
mkdir -p "$RMD_HOP_RESTORE" "$RMD_HOP_BKP"
printf 'ARC_VERSION=4.2.0\n' > "${RMD_HOP_RESTORE}/.env"
printf 'ARC_VERSION=4.1.0\n' > "${RMD_HOP_BKP}/manifest.env"
cat > "${RMD_HOP_RESTORE}/restore.sh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$@" > "${STUB_ARGV_OUT:?}"
exit 0
STUB
chmod +x "${RMD_HOP_RESTORE}/restore.sh"

RMD_ARGV_3="${WORK_ROOT}/rmd-argv-3.log"
set +e
out="$(DOCKER_HOST="ssh://user@host" PATH="${RMD_BIN}:$PATH" STUB_DOCKER_STATE="$RMD_STATE" \
  STUB_ARGV_OUT="$RMD_ARGV_3" ARC_UPGRADE_SKIP_NOTES_API=1 \
  "${DEPLOY_DIR}/upgrade.sh" v4.1.0 --restore "$RMD_HOP_BKP" --dir "$RMD_HOP_RESTORE" --allow-remote-docker 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "13g: upgrade.sh --restore delegates to restore.sh with --allow-remote-docker"
assert_contains "$(cat "$RMD_ARGV_3" 2>/dev/null || true)" "--allow-remote-docker" "13g: upgrade.sh --restore forwards --allow-remote-docker to restore.sh argv"

# ============================================================================
# 14. Fold env allowlist and memory-search proof check
# ============================================================================

echo "=== 14. Fold env allowlist and memory-search proof check ==="

# 14a. Every fixed name on the allowlist (both run-6 and only-on-some-paths) reaches Fold.
ALLOW_FIXED_VARS=(
  ADMIN_API_KEY
  ADMIN_BOOTSTRAP_TOKEN
  ATTACHMENTS_PATH
  CHUNK_SUMMARY_BATCH
  CHUNK_SUMMARY_CONCURRENCY
  DATABASE_PATH
  EMBEDDING_DIMENSION
  FILE_WATCHER_ENABLED
  FOLD_FILE_WATCHER_ENABLED
  FOLD_HEAL_ON_STARTUP
  FOLD_LOCAL_ROOTS
  FOLD_MAX_CONCURRENT_INDEX_JOBS
  JOB_MAX_CONCURRENT_INDEXING
  FOLD_PATH
  GEMINI_EMBEDDING_BASE_URL
  GEMINI_EMBEDDING_MODEL
  GOOGLE_API_KEY
  INDEXING_CONCURRENCY
  INDEXING_MAX_CHUNK_BYTES
  INDEXING_MAX_FILE_BYTES
  INDEXING_MIN_FILE_CHARS
  LLM_REQUEST_TIMEOUT_SECS
  MAX_ATTACHMENT_SIZE
  OLLAMA_URL
  OLLAMA_EMBEDDING_MODEL
  OLLAMA_PRIORITY
  OLLAMA_SEARCH_PRIORITY
  OPENAI_API_KEY
  OPENAI_MODEL
  OPENAI_EMBEDDING_MODEL
  OPENAI_COMPAT_API_KEY
  OPENAI_COMPAT_BASE_URL
  OPENAI_COMPAT_EXTRA_HEADERS
  OPENAI_COMPAT_MODEL
  OPENAI_COMPAT_PRIORITY
  OPENROUTER_API_KEY
  OPENROUTER_MODEL
  OPENROUTER_EMBEDDING_MODEL
  OPENROUTER_EMBEDDING_ENABLED
  OPENROUTER_LLM_ENABLED
  PORT
  PUBLIC_URL
  QDRANT_URL
  QDRANT_COLLECTION_PREFIX
  REPOS_PATH
  SUMMARIES_PATH
  SESSION_SECRET
  SESSION_MAX_AGE
  SQLITE_CACHE_SIZE_KB
  SQLITE_MAX_CONNECTIONS
  SQLITE_MMAP_SIZE_BYTES
  TLS_CERT_PATH
  TLS_KEY_PATH
  HOST
  HOSTNAME
  RUST_LOG
  HOME
  PATH
  TZ
  SSL_CERT_FILE
  SSL_CERT_DIR
  HTTP_PROXY
  HTTPS_PROXY
  ALL_PROXY
  NO_PROXY
  http_proxy
  https_proxy
  all_proxy
  no_proxy
)

allow_args=()
for var in "${ALLOW_FIXED_VARS[@]}"; do
  case "$var" in
    PATH) ;;
    HOME) ;;
    ADMIN_API_KEY|ADMIN_BOOTSTRAP_TOKEN) allow_args+=("${var}=fold_allow001_tok") ;; # secret-scan-ok: fake test value
    GOOGLE_API_KEY) allow_args+=("GOOGLE_API_KEY=gk_allow_test") ;; # secret-scan-ok: fake test value
    *) allow_args+=("${var}=val_${var}") ;;
  esac
done

# 14b/14c. Add prefix vars (must pass) and denied/unlisted vars (must be stripped).
allow_args+=(
  "LLM_PROVIDER_FOO_MODEL=local-qwen"
  "LLM_PROVIDER_ARC_TYPE=openai_compat"
  "AUTH_PROVIDER_OIDC_CLIENT_ID=oidc-client-1"
  "NEW_SECRET_FOR_TEST=must_not_reach_fold"
  "FOLD_TOKEN=fold_allow001_tok" # secret-scan-ok: fake test value
  "FOLD_URL=http://fold:3030"
  "PLAYER_ONE_GATEWAY_TOKEN=gw_derived_secret" # secret-scan-ok: fake test value
  "PLAYER_ONE_INTERNAL_SECRET=internal_secret_drop" # secret-scan-ok: fake test value
  "PLAYER_ONE_SEED_PASSWORD=seed_pw_drop" # secret-scan-ok: fake test value
  "ANTHROPIC_API_KEY=sk-ant-gateway-hint-drop" # secret-scan-ok: fake test value
  "ANTHROPIC_OAUTH_TOKEN=ant-oauth-arc-only-drop" # secret-scan-ok: fake test value
  "ANTHROPIC_MODEL=claude-sonnet-4-5-drop"
  "GEMINI_API_KEY=gem-unused-by-fold-drop" # secret-scan-ok: fake test value
  "FOLD_HEAL_CAP_SINCE=2026-12-01T00:00:00Z"
  "TELEGRAM_BOT_TOKEN=tg-drop"
)

set +e
allow_env="$(run_entry "${allow_args[@]}")"
allow_rc=$?
set -e
assert_eq "$allow_rc" "0" "14a: allowlisted fold entrypoint starts cleanly"
for var in "${ALLOW_FIXED_VARS[@]}"; do
  case "$var" in
    PATH) assert_contains "$allow_env" "PATH=" "14a: allowlisted PATH reaches Fold" ;;
    HOME) assert_contains "$allow_env" "HOME=/data" "14a: allowlisted HOME=/data reaches Fold" ;;
    ADMIN_API_KEY|ADMIN_BOOTSTRAP_TOKEN) assert_contains "$allow_env" "${var}=fold_allow001_tok" "14a: allowlisted ${var} reaches Fold" ;; # secret-scan-ok: fake test value
    GOOGLE_API_KEY) assert_contains "$allow_env" "GOOGLE_API_KEY=gk_allow_test" "14a: allowlisted GOOGLE_API_KEY reaches Fold" ;; # secret-scan-ok: fake test value
    *) assert_contains "$allow_env" "${var}=val_${var}" "14a: allowlisted ${var} reaches Fold" ;;
  esac
done
assert_contains "$allow_env" "LLM_PROVIDER_FOO_MODEL=local-qwen" "14b: LLM_PROVIDER_* prefix reaches Fold"
assert_contains "$allow_env" "LLM_PROVIDER_ARC_TYPE=openai_compat" "14b: LLM_PROVIDER_ARC_TYPE reaches Fold"
assert_contains "$allow_env" "LLM_PROVIDER_ARC_API_KEY=gw_derived_secret" "14b: derived LLM_PROVIDER_ARC_API_KEY reaches Fold" # secret-scan-ok: fake test value
assert_contains "$allow_env" "AUTH_PROVIDER_OIDC_CLIENT_ID=oidc-client-1" "14b: AUTH_PROVIDER_* prefix reaches Fold"
for denied in \
  NEW_SECRET_FOR_TEST \
  FOLD_TOKEN \
  FOLD_URL \
  PLAYER_ONE_GATEWAY_TOKEN \
  PLAYER_ONE_INTERNAL_SECRET \
  PLAYER_ONE_SEED_PASSWORD \
  ANTHROPIC_API_KEY \
  ANTHROPIC_OAUTH_TOKEN \
  ANTHROPIC_MODEL \
  GEMINI_API_KEY \
  FOLD_HEAL_CAP_SINCE \
  TELEGRAM_BOT_TOKEN; do
  assert_not_contains "$allow_env" "${denied}=" "14c: ${denied} does not reach Fold"
done

# 14d. Multiline value in an unlisted env var cannot spoof an allowlisted variable name.
set +e
inject_env="$(run_entry FOLD_TOKEN=fold_allow001_tok GOOGLE_API_KEY=gk_allow_test $'NEW_SECRET_FOR_TEST=line1\nLLM_PROVIDER_INJECTED=evil')" # secret-scan-ok: fake test value
inject_rc=$?
set -e
assert_eq "$inject_rc" "0" "14d: multiline unlisted var does not break entrypoint"
assert_not_contains "$inject_env" "NEW_SECRET_FOR_TEST=" "14d: unlisted multiline var is stripped"
assert_not_contains "$inject_env" "LLM_PROVIDER_INJECTED=" "14d: newline-injected LLM_PROVIDER_* name does not spoof allowlist"

# 14d2. No environment value ever appears in the final exec's argv (/proc/<pid>/cmdline).
ARGV_BIN="${WORK_ROOT}/argv-stub-bin"
mkdir -p "$ARGV_BIN"
cat > "${ARGV_BIN}/setpriv" <<'STUB'
#!/usr/bin/env bash
printf 'EXEC_ARGV:'
printf ' [%s]' "$@"
printf '\n'
STUB
chmod +x "${ARGV_BIN}/setpriv"
argv_line="${fold_entry#*- \'}"
argv_line="${argv_line%%\' #*}"
argv_line="${argv_line%\'}"
argv_line="${argv_line//\$\$/\$}"
argv_line="${argv_line//\'\'/\'}"
argv_line="${argv_line//\/run\/fold-secret\/token/${FOLD_SECRET_TEST_DIR}/token}"
argv_line="${argv_line//\/player-one/${WORK_ROOT}/guard-ok/player-one}"
argv_line="${argv_line/find \/data/true}"
set +e
argv_out="$(env -i PATH="${ARGV_BIN}:${PATH}" "${allow_args[@]}" sh -c "$argv_line" 2>&1)"
argv_rc=$?
set -e
assert_eq "$argv_rc" "0" "14d2: entrypoint reaches final setpriv exec cleanly"
assert_eq "$argv_out" "EXEC_ARGV: [--reuid=1000] [--regid=1000] [--clear-groups] [--no-new-privs] [/app/fold]" "14d2: final exec argv contains only fixed setpriv flags and /app/fold"
for secret_val in fold_allow001_tok gk_allow_test gem-unused-by-fold-drop gw_derived_secret local-qwen must_not_reach_fold claude-sonnet-4-5-drop val_OPENAI_API_KEY; do
  assert_not_contains "$argv_out" "$secret_val" "14d2: env value ${secret_val} never appears in final exec argv"
done

# 14e. smoke-check.sh proof check: fails (not warns) if /providers/embedding is not a JSON array
#      or has no enabled:true entry, or if any Compose-set Fold name or configured .env Fold
#      provider name fails to reach Fold PID 1, without printing values or false-failing on
#      Compose-style inline comments.
ALLOW_SMK_DIR="${WORK_ROOT}/allow-smk"
mkdir -p "$ALLOW_SMK_DIR"
cp "${DEPLOY_DIR}/smoke-check.sh" "${DEPLOY_DIR}/docker-compose.yml" "$ALLOW_SMK_DIR/"
cat > "${ALLOW_SMK_DIR}/.env" <<'ENVEOF'
PLAYER_ONE_GATEWAY_TOKEN=gw-secret-token-never-logged # secret-scan-ok: fake test value
GOOGLE_API_KEY=super-secret-gemini-value-never-logged # secret-scan-ok: fake test value
LLM_PROVIDER_LOCAL_TYPE=openai_compat
LLM_PROVIDER_LOCAL_MODEL=qwen3 # inline comment on non-empty value
OPENAI_COMPAT_BASE_URL=http://local-llm:8000/v1
OPENAI_COMPAT_API_KEY= # inline comment means empty
OPENROUTER_API_KEY="" # quoted empty with comment
OLLAMA_URL=# comment immediately after equals means empty
OPENAI_API_KEY=gateway-only-openai-hint-never-passed # secret-scan-ok: fake test value
ANTHROPIC_API_KEY=gateway-only-anthropic-hint-never-passed # secret-scan-ok: fake test value
ANTHROPIC_OAUTH_TOKEN=arc-only-oauth-token-never-passed # secret-scan-ok: fake test value
ANTHROPIC_MODEL=claude-sonnet-4-5-excluded
GEMINI_API_KEY=unused-gemini-key-never-passed # secret-scan-ok: fake test value
ENVEOF
# Strip test-only secret-scan markers while keeping real inline comments intact.
sed -i 's/ # secret-scan-ok:.*$//' "${ALLOW_SMK_DIR}/.env"

allow_smoke() {
  PATH="${SMK_BIN}:$PATH" SMOKE_TIMEOUT_S=1 "$@" "${ALLOW_SMK_DIR}/smoke-check.sh" http://arc.test 2>&1
}

PID1_NAMES_ALL=$'ADMIN_API_KEY\nADMIN_BOOTSTRAP_TOKEN\nDATABASE_PATH\nFILE_WATCHER_ENABLED\nOPENROUTER_LLM_ENABLED\nPORT\nQDRANT_URL\nLLM_PROVIDER_ARC_TYPE\nLLM_PROVIDER_ARC_BASE_URL\nLLM_PROVIDER_ARC_MODEL\nLLM_PROVIDER_ARC_PRIORITY\nLLM_PROVIDER_ARC_API_KEY\nGOOGLE_API_KEY\nLLM_PROVIDER_LOCAL_TYPE\nLLM_PROVIDER_LOCAL_MODEL\nOPENAI_COMPAT_BASE_URL'
set +e
out="$(allow_smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_PID1_ENV_NAMES="$PID1_NAMES_ALL")"
rc=$?
set -e
assert_eq "$rc" "0" "14e: smoke-check passes when all Compose-set and .env Fold names reach PID 1 (and inline-comment empty keys do not false-FAIL)"
assert_contains "$out" "[PASS] Fold process environment received all expected Fold and provider settings" "14e: smoke-check confirms expected env names reached Fold"
assert_not_contains "$out" "super-secret-gemini-value-never-logged" "14e: smoke-check never prints secret values on pass"
assert_not_contains "$out" "gw-secret-token-never-logged" "14e: smoke-check never prints gateway token on pass"

PID1_NAMES_MISSING_COMPOSE=$'ADMIN_API_KEY\nADMIN_BOOTSTRAP_TOKEN\nDATABASE_PATH\nFILE_WATCHER_ENABLED\nPORT\nQDRANT_URL\nLLM_PROVIDER_ARC_TYPE\nLLM_PROVIDER_ARC_BASE_URL\nLLM_PROVIDER_ARC_MODEL\nLLM_PROVIDER_ARC_PRIORITY\nLLM_PROVIDER_ARC_API_KEY\nGOOGLE_API_KEY\nLLM_PROVIDER_LOCAL_TYPE\nLLM_PROVIDER_LOCAL_MODEL\nOPENAI_COMPAT_BASE_URL'
set +e
out="$(allow_smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_PID1_ENV_NAMES="$PID1_NAMES_MISSING_COMPOSE")"
rc=$?
set -e
assert_eq "$rc" "1" "14e: smoke-check fails when a Compose-set name (OPENROUTER_LLM_ENABLED) is dropped from Fold PID 1"
assert_contains "$out" "[FAIL] Fold process environment is missing expected setting(s): OPENROUTER_LLM_ENABLED" "14e: smoke-check names dropped Compose-set variable OPENROUTER_LLM_ENABLED"

PID1_NAMES_MISSING_ARC_KEY=$'ADMIN_API_KEY\nADMIN_BOOTSTRAP_TOKEN\nDATABASE_PATH\nFILE_WATCHER_ENABLED\nOPENROUTER_LLM_ENABLED\nPORT\nQDRANT_URL\nLLM_PROVIDER_ARC_TYPE\nLLM_PROVIDER_ARC_BASE_URL\nLLM_PROVIDER_ARC_MODEL\nLLM_PROVIDER_ARC_PRIORITY\nGOOGLE_API_KEY\nLLM_PROVIDER_LOCAL_TYPE\nLLM_PROVIDER_LOCAL_MODEL\nOPENAI_COMPAT_BASE_URL'
set +e
out="$(allow_smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_PID1_ENV_NAMES="$PID1_NAMES_MISSING_ARC_KEY")"
rc=$?
set -e
assert_eq "$rc" "1" "14e: smoke-check fails when derived LLM_PROVIDER_ARC_API_KEY is missing while PLAYER_ONE_GATEWAY_TOKEN is in .env"
assert_contains "$out" "[FAIL] Fold process environment is missing expected setting(s): LLM_PROVIDER_ARC_API_KEY" "14e: smoke-check names missing LLM_PROVIDER_ARC_API_KEY"

PID1_NAMES_MISSING_LLM=$'ADMIN_API_KEY\nADMIN_BOOTSTRAP_TOKEN\nDATABASE_PATH\nFILE_WATCHER_ENABLED\nOPENROUTER_LLM_ENABLED\nPORT\nQDRANT_URL\nLLM_PROVIDER_ARC_TYPE\nLLM_PROVIDER_ARC_BASE_URL\nLLM_PROVIDER_ARC_MODEL\nLLM_PROVIDER_ARC_PRIORITY\nLLM_PROVIDER_ARC_API_KEY\nGOOGLE_API_KEY\nLLM_PROVIDER_LOCAL_TYPE\nOPENAI_COMPAT_BASE_URL'
set +e
out="$(allow_smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_PID1_ENV_NAMES="$PID1_NAMES_MISSING_LLM")"
rc=$?
set -e
assert_eq "$rc" "1" "14e: smoke-check fails (not warns) when an LLM_PROVIDER_* var from .env does not reach Fold PID 1"
assert_contains "$out" "[FAIL] Fold process environment is missing expected setting(s): LLM_PROVIDER_LOCAL_MODEL" "14e: smoke-check names the missing LLM_PROVIDER_* variable"
assert_not_contains "$out" "super-secret-gemini-value-never-logged" "14e: smoke-check never prints secret values on fail"
assert_not_contains "$out" "qwen3" "14e: smoke-check never prints LLM_PROVIDER_* values on fail"

PID1_NAMES_MISSING_FIXED=$'ADMIN_API_KEY\nADMIN_BOOTSTRAP_TOKEN\nDATABASE_PATH\nFILE_WATCHER_ENABLED\nOPENROUTER_LLM_ENABLED\nPORT\nQDRANT_URL\nLLM_PROVIDER_ARC_TYPE\nLLM_PROVIDER_ARC_BASE_URL\nLLM_PROVIDER_ARC_MODEL\nLLM_PROVIDER_ARC_PRIORITY\nLLM_PROVIDER_ARC_API_KEY\nGOOGLE_API_KEY\nLLM_PROVIDER_LOCAL_TYPE\nLLM_PROVIDER_LOCAL_MODEL'
set +e
out="$(allow_smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_PID1_ENV_NAMES="$PID1_NAMES_MISSING_FIXED")"
rc=$?
set -e
assert_eq "$rc" "1" "14e: smoke-check fails when a fixed Fold provider key from .env does not reach Fold PID 1"
assert_contains "$out" "[FAIL] Fold process environment is missing expected setting(s): OPENAI_COMPAT_BASE_URL" "14e: smoke-check names the missing fixed provider variable"

set +e
out="$(allow_smoke env STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_PID1_ENV_NAMES="")"
rc=$?
set -e
assert_eq "$rc" "1" "14e: smoke-check fails closed when Fold /proc/1/environ cannot be read"
assert_contains "$out" "[FAIL] Could not read Fold process environment names (/proc/1/environ)" "14e: smoke-check explains unreadable /proc/1/environ"

set +e
out="$(allow_smoke env STUB_FOLD_PROVIDERS='[{"id":"p1","enabled": false}]' STUB_FOLD_PID1_ENV_NAMES="$PID1_NAMES_ALL")"
rc=$?
set -e
assert_eq "$rc" "1" "14e: smoke-check fails (not warns) when GET /providers/embedding has no enabled:true entry"
assert_contains "$out" "[FAIL] Fold has no embedding provider" "14e: disabled embedding provider produces FAIL"

set +e
out="$(allow_smoke env STUB_FOLD_PROVIDERS='{"error":"unauthorized"}' STUB_FOLD_PID1_ENV_NAMES="$PID1_NAMES_ALL")"
rc=$?
set -e
assert_eq "$rc" "1" "14e: smoke-check fails (not warns) when GET /providers/embedding returns non-array JSON (e.g. 401)"
assert_contains "$out" "[FAIL] Could not read Fold's embedding providers" "14e: non-array /providers/embedding produces FAIL"

# Fold-scoped compose parse must ignore the ui service's environment: block.
ALLOW_SMK_UI_DIR="${WORK_ROOT}/allow-smk-ui"
mkdir -p "$ALLOW_SMK_UI_DIR"
cp "${DEPLOY_DIR}/smoke-check.sh" "${ALLOW_SMK_DIR}/.env" "$ALLOW_SMK_UI_DIR/"
awk '
  /^  ui:$/ { in_ui = 1 }
  in_ui && /^    environment:$/ {
    print
    print "      UI_ONLY_SENTINEL: \"1\""
    in_ui = 0
    next
  }
  { print }
' "${DEPLOY_DIR}/docker-compose.yml" > "${ALLOW_SMK_UI_DIR}/docker-compose.yml"
set +e
out="$(PATH="${SMK_BIN}:$PATH" SMOKE_TIMEOUT_S=1 STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_PID1_ENV_NAMES="$PID1_NAMES_ALL" "${ALLOW_SMK_UI_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "14e: fold-scoped compose parse ignores ui service environment: block"
assert_contains "$out" "[PASS] Fold process environment received all expected Fold and provider settings" "14e: ui environment vars are not expected in Fold PID 1"

# Smoke-check must FAIL when the fold-scoped compose parse returns no names (even when ui has environment:).
ALLOW_SMK_EMPTY_DIR="${WORK_ROOT}/allow-smk-empty-compose"
mkdir -p "$ALLOW_SMK_EMPTY_DIR"
cp "${DEPLOY_DIR}/smoke-check.sh" "${ALLOW_SMK_DIR}/.env" "$ALLOW_SMK_EMPTY_DIR/"
awk '
  /^  fold:$/ { in_fold = 1; print; next }
  in_fold && /^  [a-zA-Z0-9_-]+:/ { in_fold = 0; skip_env = 0; print; next }
  in_fold && /^    environment:$/ { skip_env = 1; next }
  skip_env && /^    [a-zA-Z0-9_-]+:/ { skip_env = 0; print; next }
  skip_env { next }
  { print }
' "${DEPLOY_DIR}/docker-compose.yml" > "${ALLOW_SMK_EMPTY_DIR}/docker-compose.yml"
set +e
out="$(PATH="${SMK_BIN}:$PATH" SMOKE_TIMEOUT_S=1 STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_PID1_ENV_NAMES="$PID1_NAMES_ALL" "${ALLOW_SMK_EMPTY_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "14e: smoke-check fails when compose fold environment: parse returns no names"
assert_contains "$out" "[FAIL] Could not read expected Fold environment names from ${ALLOW_SMK_EMPTY_DIR}/docker-compose.yml" "14e: empty fold compose parse produces FAIL"

# Smoke-check must run the /proc/1/environ exec as 1000:1000 (Fold's UID/GID); without -u 1000:1000 it must fail.
ALLOW_SMK_NO_UID_DIR="${WORK_ROOT}/allow-smk-no-uid"
mkdir -p "$ALLOW_SMK_NO_UID_DIR"
cp "${DEPLOY_DIR}/docker-compose.yml" "${ALLOW_SMK_DIR}/.env" "$ALLOW_SMK_NO_UID_DIR/"
sed 's/exec -T -u 1000:1000 fold/exec -T fold/' "${DEPLOY_DIR}/smoke-check.sh" > "${ALLOW_SMK_NO_UID_DIR}/smoke-check.sh"
chmod +x "${ALLOW_SMK_NO_UID_DIR}/smoke-check.sh"
set +e
out="$(PATH="${SMK_BIN}:$PATH" SMOKE_TIMEOUT_S=1 STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_PID1_ENV_NAMES="$PID1_NAMES_ALL" "${ALLOW_SMK_NO_UID_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "14e: smoke-check fails if /proc/1/environ exec omits -u 1000:1000"
assert_contains "$out" "[FAIL] Could not read Fold process environment names (/proc/1/environ)" "14e: missing -u 1000:1000 reports unreadable /proc/1/environ"

# ============================================================================
# 15. Post-Docker-setup sudo smoke-check and unreachable-Docker warnings
# ============================================================================

echo "=== 15. Post-Docker-setup sudo smoke-check and unreachable-Docker warnings ==="

# Minimal system bin directory derived from SAFE_SYS_BIN without curl so S15_BIN/curl
# handles all curl calls and Docker/sudo remain genuinely absent.
S15_SYS_BIN="${WORK_ROOT}/s15-sys-bin"
S15_BIN="${WORK_ROOT}/s15-bin"
S15_STATE="${WORK_ROOT}/s15-state"
mkdir -p "$S15_SYS_BIN" "$S15_BIN" "$S15_STATE"
for _s15_entry in "${SAFE_SYS_BIN}"/*; do
  [[ -e "$_s15_entry" ]] || continue
  _s15_name="$(basename -- "$_s15_entry")"
  [[ "$_s15_name" == "curl" ]] && continue
  ln -sf "$_s15_entry" "${S15_SYS_BIN}/${_s15_name}"
done
unset _s15_entry _s15_name

# Curl stub: handles get.docker.com, delegates file:// tarballs to real curl,
# and delegates smoke-check HTTP requests to SMK_BIN/curl.
cat > "${S15_BIN}/curl" <<EOF
#!/usr/bin/env bash
for arg in "\$@"; do
  if [[ "\$arg" == "https://get.docker.com" ]]; then
    out_file=""
    prev=""
    for a in "\$@"; do
      if [[ "\$prev" == "-o" ]]; then out_file="\$a"; fi
      prev="\$a"
    done
    printf '#!/bin/sh\necho "installing docker"\n' > "\$out_file"
    exit 0
  fi
  if [[ "\$arg" == file://* ]]; then
    exec "${SAFE_SYS_BIN}/curl" "\$@"
  fi
done
exec "${SMK_BIN}/curl" "\$@"
EOF
chmod +x "${S15_BIN}/curl"

# Docker stub that refuses plain (non-sudo) calls with permission denied — matching
# Linux/WSL2 right after usermod -aG docker before the user logs out and back in.
S15_DOCKER_TMPL="${WORK_ROOT}/s15-docker-tmpl"
cat > "$S15_DOCKER_TMPL" <<EOF
#!/usr/bin/env bash
set -euo pipefail
printf 'via_sudo=%s %s\n' "\${STUB_VIA_SUDO:-0}" "\$*" >> "${S15_STATE}/docker.log"
if [[ "\${STUB_VIA_SUDO:-0}" != "1" ]]; then
  printf 'permission denied while trying to connect to the Docker daemon socket at unix:///var/run/docker.sock: connect: permission denied\n' >&2
  exit 1
fi
case "\$*" in
  "info") exit 0 ;;
  "info --format {{.OperatingSystem}}") echo "Ubuntu 24.04.1 LTS"; exit 0 ;;
  "info --format {{.Name}}") echo "test-host"; exit 0 ;;
  "version --format {{.Server.Version}}") echo "27.3.1"; exit 0 ;;
  "compose version") echo "Docker Compose version v2.29.7"; exit 0 ;;
  "compose version --short") echo "2.29.7"; exit 0 ;;
  "context show") echo "default"; exit 0 ;;
  "context inspect --format {{.Endpoints.docker.Host}}") echo "unix:///var/run/docker.sock"; exit 0 ;;
  "compose pull"|"compose up -d") exit 0 ;;
  *) exec "${SMK_BIN}/docker" "\$@" ;;
esac
EOF
chmod +x "$S15_DOCKER_TMPL"

cat > "${S15_BIN}/sudo" <<EOF
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "\$*" >> "${S15_STATE}/sudo.log"
if [[ "\${1:-}" == "-n" ]]; then
  shift
fi
if [[ "\${1:-}" == "sh" && "\${2:-}" == *get-docker.sh ]]; then
  cp "${S15_DOCKER_TMPL}" "${S15_BIN}/docker"
  chmod +x "${S15_BIN}/docker"
  exit 0
fi
if [[ "\${1:-}" == "usermod" ]]; then
  exit 0
fi
if [[ "\${1:-}" == "docker" ]]; then
  shift
  STUB_VIA_SUDO=1 exec "${S15_BIN}/docker" "\$@"
fi
exit 0
EOF
chmod +x "${S15_BIN}/sudo"

# 15a. Right after install.sh sets Docker up on Linux and WSL2, smoke-check.sh uses
#      sudo -n and runs all 7 container and Fold checks (including docker inspect via sudo -n).
S15_PATH="${S15_BIN}:${S15_SYS_BIN}"
for s15_os in linux wsl2; do
  rm -f "${S15_BIN}/docker"
  : > "${S15_STATE}/docker.log"
  : > "${S15_STATE}/sudo.log"
  s15_dir="${WORK_ROOT}/s15-ok-${s15_os}"
  set +e
  out="$(PATH="$S15_PATH" USER=alice SMOKE_TIMEOUT_S=1 \
    ARC_INSTALL_OS_OVERRIDE="$s15_os" ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    STUB_FOLD_PROVIDERS="$PROVIDERS_OK" STUB_FOLD_OLD_REFUSAL=1 STUB_GATEWAY_MODELS_JSON="$MODELS_NONE" \
    "${DEPLOY_DIR}/install.sh" \
      --non-interactive --install-docker --no-voice "${PROV[@]}" \
      --dir "$s15_dir" --tarball-url "file://${TGZ_410}" \
      --username "alice" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
  rc=$?
  set -e
  assert_eq "$rc" "0" "15a (${s15_os}): install.sh succeeds after setting Docker up when smoke-check uses sudo -n"
  for svc in traefik ui gateway search-indexer; do
    assert_contains "$out" "[PASS] Compose service '${svc}' is running" "15a (${s15_os}): smoke-check verified service '${svc}' via sudo"
  done
  assert_contains "$out" "[PASS] Fold container /health returned 200" "15a (${s15_os}): smoke-check verified Fold /health via sudo"
  assert_contains "$out" "[PASS] Fold has an embedding provider" "15a (${s15_os}): smoke-check verified Fold embedding provider via sudo"
  assert_contains "$out" "[PASS] Fold process environment received all expected Fold and provider settings" "15a (${s15_os}): smoke-check verified Fold PID 1 env via sudo"
  assert_contains "$out" "Summary: 13 passed, 0 failed, 1 warning(s)" "15a (${s15_os}): smoke-check ran all 13 checks (not 6/0)"
  assert_contains "$(cat "${S15_STATE}/docker.log")" "via_sudo=1 inspect -f {{.State.StartedAt}} fold-cid" "15a (${s15_os}): smoke-check ran docker inspect via sudo"
  assert_contains "$(cat "${S15_STATE}/sudo.log")" "-n docker compose -f ${s15_dir}/docker-compose.yml ps --services --status running" "15a (${s15_os}): smoke-check invoked sudo with -n for compose"
  assert_contains "$(cat "${S15_STATE}/sudo.log")" "-n docker inspect -f {{.State.StartedAt}} fold-cid" "15a (${s15_os}): smoke-check invoked sudo with -n for inspect"
done

# 15b. Right after install.sh sets Docker up on Linux and WSL2, a down Fold or missing
#      embedding provider fails install.sh just as it would from a fresh login.
rm -f "${S15_BIN}/docker"
set +e
out="$(PATH="$S15_PATH" USER=alice SMOKE_TIMEOUT_S=1 \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  STUB_FOLD_RUNNING=0 STUB_FOLD_PROVIDERS="$PROVIDERS_OK" \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --install-docker --no-voice "${PROV[@]}" \
    --dir "${WORK_ROOT}/s15-fold-down-linux" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "15b (linux): install.sh fails after Docker setup when Fold is not running"
assert_contains "$out" "[FAIL] Compose service 'fold' is not running" "15b (linux): failure names Fold not running"
assert_contains "$out" "Arc started, but the smoke check did not pass." "15b (linux): install.sh reports smoke check failure"

rm -f "${S15_BIN}/docker"
set +e
out="$(PATH="$S15_PATH" USER=alice SMOKE_TIMEOUT_S=1 \
  ARC_INSTALL_OS_OVERRIDE=wsl2 ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  STUB_FOLD_PROVIDER=0 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --install-docker --no-voice "${PROV[@]}" \
    --dir "${WORK_ROOT}/s15-fold-noprov-wsl2" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "15b (wsl2): install.sh fails after Docker setup when Fold has no embedding provider"
assert_contains "$out" "[FAIL] Fold has no embedding provider" "15b (wsl2): failure names missing embedding provider"
assert_contains "$out" "Arc started, but the smoke check did not pass." "15b (wsl2): install.sh reports smoke check failure"

# 15c. Run by hand when Docker cannot be reached, smoke-check.sh names every unchecked
#      line as a warning, says how to check it, and never prints a clean pass.
S15_EXPECTED_UNCHECKED=(
  "Compose service 'traefik' is running"
  "Compose service 'ui' is running"
  "Compose service 'gateway' is running"
  "Compose service 'search-indexer' is running"
  "Compose service 'fold' is running and Fold /health returns 200"
  "Fold has an embedding provider"
  "Fold process environment received all expected Fold and provider settings"
)

# 15c(i). Permission denied on Docker socket (e.g. same shell before re-login).
cp "$S15_DOCKER_TMPL" "${S15_BIN}/docker"
chmod +x "${S15_BIN}/docker"
set +e
out="$(PATH="$S15_PATH" SMOKE_TIMEOUT_S=1 "${SMK_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "15c(i): hand-run smoke-check with Docker permission denied exits 0 with warnings"
for line in "${S15_EXPECTED_UNCHECKED[@]}"; do
  assert_contains "$out" "[WARN] Not checked: ${line}" "15c(i): warns for unchecked line (${line})"
done
assert_contains "$out" "cannot reach Docker: permission denied" "15c(i): explains Docker permission denied"
assert_contains "$out" "log out and back in" "15c(i): tells user to log out and back in"
assert_contains "$out" "sudo ./smoke-check.sh" "15c(i): tells user how to run with sudo"
assert_contains "$out" "Summary: 6 passed, 0 failed, 7 warning(s)" "15c(i): summary counts all 7 warnings"
assert_not_contains "$out" "Arc is up at" "15c(i): never prints a clean 'Arc is up' line when checks did not run"
assert_contains "$out" "Arc answered over HTTP at http://arc.test, but 7 container and memory-search check(s) could not run (see warnings above)." "15c(i): closing line says 7 checks could not run"

# 15c(ii). docker command missing from PATH.
rm -f "${S15_BIN}/docker"
set +e
out="$(PATH="$S15_PATH" SMOKE_TIMEOUT_S=1 "${SMK_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "15c(ii): hand-run smoke-check without docker binary exits 0 with warnings"
for line in "${S15_EXPECTED_UNCHECKED[@]}"; do
  assert_contains "$out" "[WARN] Not checked: ${line}" "15c(ii): warns for unchecked line (${line})"
done
assert_contains "$out" "docker command not found" "15c(ii): explains docker command not found"
assert_contains "$out" "on the host running Docker" "15c(ii): tells user how to check on Docker host"
assert_contains "$out" "Summary: 6 passed, 0 failed, 7 warning(s)" "15c(ii): summary counts all 7 warnings"
assert_not_contains "$out" "Arc is up at" "15c(ii): never prints clean pass without docker binary"

# 15c(iii). docker-compose.yml missing beside smoke-check.sh.
cp "$S15_DOCKER_TMPL" "${S15_BIN}/docker"
chmod +x "${S15_BIN}/docker"
S15_NOCOMP_DIR="${WORK_ROOT}/s15-nocomp"
mkdir -p "$S15_NOCOMP_DIR"
cp "${DEPLOY_DIR}/smoke-check.sh" "$S15_NOCOMP_DIR/"
set +e
out="$(PATH="$S15_PATH" SMOKE_TIMEOUT_S=1 "${S15_NOCOMP_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "15c(iii): hand-run smoke-check without docker-compose.yml exits 0 with warnings"
for line in "${S15_EXPECTED_UNCHECKED[@]}"; do
  assert_contains "$out" "[WARN] Not checked: ${line}" "15c(iii): warns for unchecked line (${line})"
done
assert_contains "$out" "docker-compose.yml not found" "15c(iii): explains missing docker-compose.yml"
assert_contains "$out" "from your Arc install folder" "15c(iii): tells user to run from install folder"
assert_contains "$out" "Summary: 6 passed, 0 failed, 7 warning(s)" "15c(iii): summary counts all 7 warnings"
assert_not_contains "$out" "Arc is up at" "15c(iii): never prints clean pass without docker-compose.yml"

# 15c(iv). Docker daemon unreachable (Cannot connect to the Docker daemon).
S15_DAEMON_BIN="${WORK_ROOT}/s15-daemon-bin"
mkdir -p "$S15_DAEMON_BIN"
cp "${S15_BIN}/curl" "${S15_DAEMON_BIN}/curl"
cat > "${S15_DAEMON_BIN}/docker" <<'STUB'
#!/usr/bin/env bash
printf 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n' >&2
exit 1
STUB
chmod +x "${S15_DAEMON_BIN}/docker"
set +e
out="$(PATH="${S15_DAEMON_BIN}:${S15_SYS_BIN}" SMOKE_TIMEOUT_S=1 "${SMK_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "15c(iv): hand-run smoke-check with stopped daemon exits 0 with warnings"
for line in "${S15_EXPECTED_UNCHECKED[@]}"; do
  assert_contains "$out" "[WARN] Not checked: ${line}" "15c(iv): warns for unchecked line (${line})"
done
assert_contains "$out" "cannot connect to the Docker daemon" "15c(iv): explains daemon unreachable"
assert_contains "$out" "start Docker" "15c(iv): tells user to start Docker"
assert_contains "$out" "Summary: 6 passed, 0 failed, 7 warning(s)" "15c(iv): summary counts all 7 warnings"
assert_not_contains "$out" "Arc is up at" "15c(iv): never prints clean pass when daemon unreachable"

# 15c(v). Unreachable Docker with SMOKE_CHECK_FOLD=0 warns only for the 4 container lines.
set +e
out="$(PATH="$S15_PATH" SMOKE_TIMEOUT_S=1 SMOKE_CHECK_FOLD=0 "${SMK_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "15c(v): hand-run smoke-check with SMOKE_CHECK_FOLD=0 and unreachable Docker exits 0"
assert_contains "$out" "Summary: 6 passed, 0 failed, 4 warning(s)" "15c(v): warns for 4 container lines when Fold checks are disabled"
assert_not_contains "$out" "Fold has an embedding provider" "15c(v): omits Fold warnings when SMOKE_CHECK_FOLD=0"
assert_not_contains "$out" "Arc is up at" "15c(v): never prints clean pass when container checks did not run"
assert_contains "$out" "Fold memory-search checks were skipped (SMOKE_CHECK_FOLD=0)" "15c(v): closing line notes Fold checks were skipped too"

# 15d. SMOKE_USE_SUDO_DOCKER=1 placed in .env is never imported (cannot escalate to sudo from .env).
S15_ENVSUDO_DIR="${WORK_ROOT}/s15-envsudo"
mkdir -p "$S15_ENVSUDO_DIR"
cp "${DEPLOY_DIR}/smoke-check.sh" "${DEPLOY_DIR}/docker-compose.yml" "$S15_ENVSUDO_DIR/"
printf 'SMOKE_USE_SUDO_DOCKER=1\n' > "${S15_ENVSUDO_DIR}/.env"
: > "${S15_STATE}/docker.log"
set +e
out="$(PATH="$S15_PATH" SMOKE_TIMEOUT_S=1 STUB_FOLD_PROVIDERS="$PROVIDERS_OK" "${S15_ENVSUDO_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "15d: smoke-check with SMOKE_USE_SUDO_DOCKER=1 only in .env finishes cleanly"
assert_not_contains "$(cat "${S15_STATE}/docker.log")" "via_sudo=1" "15d: SMOKE_USE_SUDO_DOCKER=1 in .env never invokes sudo"
assert_contains "$out" "Summary: 6 passed, 0 failed, 7 warning(s)" "15d: without shell SMOKE_USE_SUDO_DOCKER=1, permission denied warns on all 7 checks"

# 15e. SMOKE_USE_SUDO_DOCKER=1 uses `sudo -n` (never hangs waiting for a password) and
#      diagnoses the password-required error with `sudo ./smoke-check.sh` as the re-run hint.
S15_SUDOPW_BIN="${WORK_ROOT}/s15-sudopw-bin"
mkdir -p "$S15_SUDOPW_BIN"
cp "${S15_BIN}/curl" "${S15_SUDOPW_BIN}/curl"
cp "$S15_DOCKER_TMPL" "${S15_SUDOPW_BIN}/docker"
chmod +x "${S15_SUDOPW_BIN}/docker"
cat > "${S15_SUDOPW_BIN}/sudo" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "${S15_STATE}/sudopw.log"
if [[ "\${1:-}" != "-n" ]]; then
  printf 'ERROR: sudo called without -n\n' >&2
  exit 99
fi
printf 'sudo: a password is required\n' >&2
exit 1
EOF
chmod +x "${S15_SUDOPW_BIN}/sudo"
: > "${S15_STATE}/sudopw.log"
set +e
out="$(PATH="${S15_SUDOPW_BIN}:${S15_SYS_BIN}" SMOKE_TIMEOUT_S=1 SMOKE_USE_SUDO_DOCKER=1 \
  "${SMK_DIR}/smoke-check.sh" http://arc.test 2>&1 </dev/null)"
rc=$?
set -e
assert_eq "$rc" "0" "15e: smoke-check with SMOKE_USE_SUDO_DOCKER=1 when sudo -n needs a password exits 0 with warnings"
assert_contains "$(cat "${S15_STATE}/sudopw.log")" "-n docker compose -f ${SMK_DIR}/docker-compose.yml ps --services --status running" "15e: smoke-check invokes sudo with -n"
for line in "${S15_EXPECTED_UNCHECKED[@]}"; do
  assert_contains "$out" "[WARN] Not checked: ${line}" "15e: warns for unchecked line (${line})"
done
assert_contains "$out" "sudo needs a password to reach Docker" "15e: names the password-required reason"
assert_contains "$out" "run: sudo ./smoke-check.sh" "15e: gives sudo ./smoke-check.sh as the re-run hint"
assert_not_contains "$out" "SMOKE_USE_SUDO_DOCKER=1 ./smoke-check.sh" "15e: re-run hint does not suggest non-interactive SMOKE_USE_SUDO_DOCKER=1"
assert_contains "$out" "Summary: 6 passed, 0 failed, 7 warning(s)" "15e: summary counts all 7 warnings"
assert_not_contains "$out" "Arc is up at" "15e: never prints clean pass when sudo -n needed a password"

# Also check sudo ./smoke-check.sh re-run hint when SMOKE_USE_SUDO_DOCKER=1 hits daemon-stopped.
cat > "${S15_DAEMON_BIN}/sudo" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" == "-n" ]]; then shift; fi
if [[ "\${1:-}" == "docker" ]]; then shift; exec "${S15_DAEMON_BIN}/docker" "\$@"; fi
exit 0
EOF
chmod +x "${S15_DAEMON_BIN}/sudo"
set +e
out="$(PATH="${S15_DAEMON_BIN}:${S15_SYS_BIN}" SMOKE_TIMEOUT_S=1 SMOKE_USE_SUDO_DOCKER=1 \
  "${SMK_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "15e: SMOKE_USE_SUDO_DOCKER=1 with stopped daemon exits 0 with warnings"
assert_contains "$out" "re-run: sudo ./smoke-check.sh" "15e: daemon-stopped re-run hint under SMOKE_USE_SUDO_DOCKER=1 uses sudo ./smoke-check.sh"
assert_not_contains "$out" "SMOKE_USE_SUDO_DOCKER=1 ./smoke-check.sh" "15e: daemon-stopped hint does not suggest SMOKE_USE_SUDO_DOCKER=1"

# 15f. Clean "Arc is up" line is replaced whenever SMOKE_CHECK_DOCKER=0 or SMOKE_CHECK_FOLD=0 skips checks.
set +e
out="$(PATH="${SMK_BIN}:$PATH" SMOKE_TIMEOUT_S=1 SMOKE_CHECK_DOCKER=0 "${SMK_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "15f: SMOKE_CHECK_DOCKER=0 exits 0"
assert_not_contains "$out" "Arc is up at" "15f: SMOKE_CHECK_DOCKER=0 does not print clean 'Arc is up' line"
assert_contains "$out" "container and memory-search checks were skipped (SMOKE_CHECK_DOCKER=0)" "15f: SMOKE_CHECK_DOCKER=0 states what was skipped"

set +e
out="$(PATH="${SMK_BIN}:$PATH" SMOKE_TIMEOUT_S=1 SMOKE_CHECK_FOLD=0 "${SMK_DIR}/smoke-check.sh" http://arc.test 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "15f: SMOKE_CHECK_FOLD=0 with reachable Docker exits 0"
assert_not_contains "$out" "Arc is up at" "15f: SMOKE_CHECK_FOLD=0 does not print clean 'Arc is up' line"
assert_contains "$out" "Fold memory-search checks were skipped (SMOKE_CHECK_FOLD=0)" "15f: SMOKE_CHECK_FOLD=0 states Fold checks were skipped"

# 15g. install.sh passes SMOKE_USE_SUDO_DOCKER=0 when plain docker works, overriding
#      any stale SMOKE_USE_SUDO_DOCKER=1 in the caller's environment.
S15_NOSUDO_BIN="${WORK_ROOT}/s15-nosudo-bin"
mkdir -p "$S15_NOSUDO_BIN"
cp "${S15_BIN}/curl" "${S15_NOSUDO_BIN}/curl"
cat > "${S15_NOSUDO_BIN}/docker" <<EOF
#!/usr/bin/env bash
set -euo pipefail
STUB_VIA_SUDO=1 exec "$S15_DOCKER_TMPL" "\$@"
EOF
cat > "${S15_NOSUDO_BIN}/sudo" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "${S15_STATE}/nosudo.log"
printf 'sudo should not have been called\n' >&2
exit 99
EOF
chmod +x "${S15_NOSUDO_BIN}/docker" "${S15_NOSUDO_BIN}/sudo"
: > "${S15_STATE}/nosudo.log"
set +e
out="$(PATH="${S15_NOSUDO_BIN}:${S15_SYS_BIN}" USER=alice SMOKE_TIMEOUT_S=1 SMOKE_USE_SUDO_DOCKER=1 \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  STUB_FOLD_PROVIDERS="$PROVIDERS_OK" \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --no-voice "${PROV[@]}" \
    --dir "${WORK_ROOT}/s15-nosudo-inst" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "15g: install.sh passes SMOKE_USE_SUDO_DOCKER=0 when plain docker works (overriding caller env)"
assert_eq "$(cat "${S15_STATE}/nosudo.log" 2>/dev/null || true)" "" "15g: smoke-check does not invoke sudo when install.sh ran plain docker"
assert_contains "$out" "Summary: 13 passed, 0 failed" "15g: all 13 checks passed with plain docker"

# ============================================================================
# 16. Single Arc per machine: refuse second folder when project "arc" exists
# ============================================================================

echo "=== 16. Single Arc per machine collision guard ==="

S16_BIN="${WORK_ROOT}/s16-bin"
S16_STATE="${WORK_ROOT}/s16-state"
make_docker_stub "$S16_BIN" "$S16_STATE"

S16_DIR1="${WORK_ROOT}/s16-arc-one"
mkdir -p "$S16_DIR1"

# 16a. Running Arc project from folder 1 -> install into folder 2 is refused before anything changes.
S16_DIR2="${WORK_ROOT}/s16-arc-two-running"
: > "${S16_STATE}/docker.log"
S16_PS_RUNNING="$(printf 'c1|running|arc|gateway|ghcr.io/1p-dev/arc/gateway:4.1.0|%s\nc2|running|arc|fold|ghcr.io/1p-dev/fold-community:0.6.4|%s' "$S16_DIR1" "$S16_DIR1")"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES="$S16_PS_RUNNING" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16a: install.sh refuses second folder while arc project is running"
assert_contains "$out" "Refusing to install Arc in ${S16_DIR2}" "16a: refusal names requested folder"
assert_contains "$out" 'Docker Compose project "arc", running' "16a: refusal reports running state"
assert_contains "$out" "$S16_DIR1" "16a: refusal names existing folder"
assert_contains "$out" "Nothing was changed." "16a: refusal confirms nothing was changed"
assert_contains "$out" "move the folder yourself" "16a: refusal gives operator move guidance"
assert_contains "$out" "docker compose up -d --force-recreate" "16a: move guidance uses --force-recreate so working_dir updates"
assert_contains "$out" "deletes all existing Arc data volumes; back up first" "16a: down -v explicitly warns about data deletion"
assert_contains "$out" "docker compose down -v" "16a: refusal gives fresh-replace guidance"
assert_eq "$([[ -e "$S16_DIR2" ]] && echo exists || echo absent)" "absent" "16a: second folder was not created"
assert_not_contains "$(cat "${S16_STATE}/docker.log")" "compose pull" "16a: did not run docker compose pull"
assert_not_contains "$(cat "${S16_STATE}/docker.log")" "compose up" "16a: did not run docker compose up"

# 16b. Stopped (`exited`) Arc project from folder 1 -> install into folder 2 is also refused before anything changes.
S16_DIR2_STOP="${WORK_ROOT}/s16-arc-two-stopped"
: > "${S16_STATE}/docker.log"
S16_PS_STOPPED="$(printf 'c1|exited|arc|gateway|ghcr.io/1p-dev/arc/gateway:4.1.0|%s\nc2|exited|arc|fold|ghcr.io/1p-dev/fold-community:0.6.4|%s' "$S16_DIR1" "$S16_DIR1")"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES="$S16_PS_STOPPED" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_STOP" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16b: install.sh refuses second folder while arc project is stopped"
assert_contains "$out" 'Docker Compose project "arc", stopped' "16b: refusal reports stopped state"
assert_contains "$out" "$S16_DIR1" "16b: refusal names existing stopped folder"
assert_contains "$out" "Nothing was changed." "16b: refusal confirms nothing was changed"
assert_eq "$([[ -e "$S16_DIR2_STOP" ]] && echo exists || echo absent)" "absent" "16b: second folder was not created when first is stopped"
assert_not_contains "$(cat "${S16_STATE}/docker.log")" "compose up" "16b: did not run docker compose up"

# 16c. Mixed running+stopped reports running; spaces and single quote in existing folder are
#      portably shell-quoted (Bash 3.2 and Bash 5.2+ patsub_replacement); multiple folders use
#      plural wording; leading '-' uses cd --; control chars in Docker label are stripped.
S16_QUOTE_DIR="${WORK_ROOT}/bob's arc"
S16_OTHER_DIR="${WORK_ROOT}/s16 other arc"
mkdir -p "$S16_QUOTE_DIR" "$S16_OTHER_DIR"
S16_DIR2_SPACE="${WORK_ROOT}/s16-arc-two-space"
S16_PS_MIXED="$(printf 'c1|exited|arc|gateway|ghcr.io/1p-dev/arc/gateway:4.1.0|%s\nc2|running|arc|fold|ghcr.io/1p-dev/fold-community:0.6.4|%s\nc3|exited|arc|ui|ghcr.io/1p-dev/arc/ui:4.1.0|%s' "$S16_QUOTE_DIR" "$S16_QUOTE_DIR" "$S16_OTHER_DIR")"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES="$S16_PS_MIXED" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_SPACE" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16c: refuses mixed running/stopped arc project across folders"
assert_contains "$out" 'Docker Compose project "arc", running' "16c: mixed running+exited reports running"
assert_contains "$out" "$S16_QUOTE_DIR" "16c: names folder with spaces and single quote"
assert_contains "$out" "$S16_OTHER_DIR" "16c: names second distinct folder"
assert_contains "$out" "work in one of those folders:" "16c: multiple folders use plural wording"
assert_contains "$out" "cd '${WORK_ROOT}/bob'\\''s arc'" "16c: portably shell-quotes single quote in cd hint"
assert_eq "$([[ -e "$S16_DIR2_SPACE" ]] && echo exists || echo absent)" "absent" "16c: target folder not created"

# Control characters in a Docker label are stripped before printing.
S16_ESC_LABEL="$(printf '%s\033[31m-evil' "$S16_DIR1")"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES="$(printf 'c1|running|arc|gateway|ghcr.io/1p-dev/arc/gateway:4.1.0|%s' "$S16_ESC_LABEL")" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "${WORK_ROOT}/s16-arc-two-ctrl" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16c: refuses label containing control characters"
assert_not_contains "$out" $'\033' "16c: strips ESC control character from Docker label display"

# 16d. Same-folder re-run and --upgrade still work with .env present: running, stopped,
#      after `docker compose down` (leftover volumes only), trailing slash, symlink, and relative path.
S16_INSTALLED="${WORK_ROOT}/s16-installed"
S16_LINK="${WORK_ROOT}/s16-installed-link"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_INSTALLED" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "16d: initial install into folder 1 succeeds"
ln -s "$S16_INSTALLED" "$S16_LINK"
S16_ENV_BEFORE="$(cat "${S16_INSTALLED}/.env")"
S16_PS_SELF_RUN="$(printf 'c1|running|arc|gateway|ghcr.io/1p-dev/arc/gateway:4.1.0|%s' "$S16_INSTALLED")"
S16_PS_SELF_STOP="$(printf 'c1|exited|arc|gateway|ghcr.io/1p-dev/arc/gateway:4.1.0|%s' "$S16_INSTALLED")"
S16_VOLS_ALL="$(printf 'arc_player-one-home\narc_player-one-state\narc_fold-data')"

for variant in "$S16_INSTALLED" "${S16_INSTALLED}/" "$S16_LINK"; do
  set +e
  out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
    STUB_DOCKER_PS_LINES="$S16_PS_SELF_RUN" \
    ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    "${DEPLOY_DIR}/install.sh" \
      --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
      --dir "$variant" --tarball-url "file://${TGZ_410}" \
      --username "alice" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
  rc=$?
  set -e
  assert_eq "$rc" "0" "16d: same-folder re-run (${variant}) succeeds while running"
  assert_contains "$out" "Arc is already installed in" "16d: same-folder re-run (${variant}) reports already installed"
done

# Relative path with .env present still works.
set +e
out="$(cd "$WORK_ROOT" && PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES="$S16_PS_SELF_RUN" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "./s16-installed" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "16d: same-folder re-run via relative path succeeds with .env"
assert_contains "$out" "Arc is already installed in" "16d: relative-path re-run reports already installed"

set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES="$S16_PS_SELF_STOP" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_INSTALLED" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "16d: same-folder re-run succeeds while stopped"

# Same-folder re-run and --upgrade after `docker compose down` (no containers, leftover volumes) still work.
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_VOLUME_LS_LINES="$S16_VOLS_ALL" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_INSTALLED" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "16d: same-folder re-run succeeds after docker compose down (leftover volumes)"
assert_eq "$(cat "${S16_INSTALLED}/.env")" "$S16_ENV_BEFORE" "16d: same-folder re-runs never alter .env"

# --upgrade in the same folder still hands off to upgrade.sh while running and after down.
for mode in running after-down; do
  ps_arg=""
  vol_arg=""
  if [[ "$mode" == "running" ]]; then
    ps_arg="$S16_PS_SELF_RUN"
  else
    vol_arg="$S16_VOLS_ALL"
  fi
  set +e
  out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
    STUB_DOCKER_PS_LINES="$ps_arg" STUB_DOCKER_VOLUME_LS_LINES="$vol_arg" \
    ARC_UPGRADE_SKIP_NOTES_API=1 \
    ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    "${DEPLOY_DIR}/install.sh" \
      --upgrade v4.2.0 --dry-run --skip-smoke --dir "$S16_INSTALLED" \
      --tarball-url "file://${TGZ_420}" 2>&1)"
  rc=$?
  set -e
  assert_eq "$rc" "0" "16d: install.sh --upgrade in same folder (${mode}) still execs upgrade.sh"
  assert_contains "$out" "Arc upgrade: v4.1.0 -> v4.2.0" "16d: --upgrade (${mode}) reached upgrade.sh cleanly"
done

# 16e. Same-folder WITHOUT .env while Arc containers still point there (for example after moving
#      the folder without --force-recreate, or deleting .env) MUST be refused so fresh secrets are
#      never written on top of existing data.
S16_SAME_NOENV="${WORK_ROOT}/s16-same-noenv"
S16_SAME_LINK="${WORK_ROOT}/s16-same-noenv-link"
mkdir -p "$S16_SAME_NOENV"
ln -s "$S16_SAME_NOENV" "$S16_SAME_LINK"
: > "${S16_STATE}/docker.log"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES="$(printf 'c1|running|arc|gateway|ghcr.io/1p-dev/arc/gateway:4.1.0|%s' "$S16_SAME_NOENV")" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_SAME_LINK" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16e: same-folder without .env refuses when Arc containers already point there"
assert_contains "$out" "already point to this folder, but" "16e: refusal explains containers point to this folder without .env"
assert_contains "$out" "docker compose up -d --force-recreate" "16e: refusal tells moved-folder users to run --force-recreate"
assert_contains "$out" "Nothing was changed." "16e: refusal confirms nothing was changed"
assert_eq "$([[ -e "${S16_SAME_NOENV}/.env" ]] && echo exists || echo absent)" "absent" "16e: no .env was written"
assert_not_contains "$(cat "${S16_STATE}/docker.log")" "compose up" "16e: did not run docker compose up"

# Same check when the old folder itself was moved away (no longer exists on disk) while stopped containers still point at it.
S16_MOVED_OLD="${WORK_ROOT}/s16-moved-old-path"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES="$(printf 'c1|exited|arc|gateway|ghcr.io/1p-dev/arc/gateway:4.1.0|%s' "$S16_MOVED_OLD")" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_MOVED_OLD" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16e: installing into deleted/moved old path while containers still point there is refused"
assert_eq "$([[ -e "$S16_MOVED_OLD" ]] && echo exists || echo absent)" "absent" "16e: old path was not recreated"

# 16f. Missing working_dir falls back to dirname(config_files); relative config_files/working_dir
#      or missing both labels fail closed as unknown folder (never turning '.' into PWD).
S16_DIR2_CFG="${WORK_ROOT}/s16-arc-two-cfg"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES="c1|exited|arc|gateway|ghcr.io/1p-dev/arc/gateway:4.1.0|" \
  STUB_INSPECT_CONFIG_FILES="${S16_DIR1}/docker-compose.yml,${S16_DIR1}/docker-compose.override.yml" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_CFG" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16f: falls back to config_files label when working_dir is empty"
assert_contains "$out" "$S16_DIR1" "16f: config_files fallback names the existing folder"
assert_eq "$([[ -e "$S16_DIR2_CFG" ]] && echo exists || echo absent)" "absent" "16f: target folder not created on config_files fallback"

S16_DIR2_REL_CFG="${WORK_ROOT}/s16-arc-two-rel-cfg"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES="c1|exited|arc|gateway|ghcr.io/1p-dev/arc/gateway:4.1.0|" \
  STUB_INSPECT_CONFIG_FILES="docker-compose.yml" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_REL_CFG" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16f: relative config_files fails closed as unknown folder"
assert_contains "$out" "its install folder could not be determined from Docker" "16f: relative config_files does not resolve to '.' / PWD"
assert_not_contains "$out" "cd . " "16f: relative config_files never emits 'cd .'"
assert_contains "$out" "deletes all data volumes" "16f: unknown-folder message warns that down -v deletes data volumes"
assert_eq "$([[ -e "$S16_DIR2_REL_CFG" ]] && echo exists || echo absent)" "absent" "16f: target folder not created on relative config_files"

# Relative working_dir (including leading '-') is also treated as unknown folder, never passed to cd.
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES="c1|exited|arc|gateway|ghcr.io/1p-dev/arc/gateway:4.1.0|-weird" \
  STUB_INSPECT_CONFIG_FILES="" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_REL_CFG" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16f: relative working_dir (-weird) fails closed as unknown folder"
assert_contains "$out" "its install folder could not be determined from Docker" "16f: relative working_dir treated as unknown"
assert_not_contains "$out" "cd -weird" "16f: never emits unguarded cd -weird"

S16_DIR2_UNK="${WORK_ROOT}/s16-arc-two-unknown"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES="c1|exited|arc|gateway|ghcr.io/1p-dev/arc/gateway:4.1.0|" \
  STUB_INSPECT_CONFIG_FILES="" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_UNK" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16f: container without working_dir or config_files fails closed"
assert_contains "$out" "its install folder could not be determined from Docker" "16f: unknown-folder message explains missing folder label"
assert_contains "$out" "docker ps -a --filter label=com.docker.compose.project=arc" "16f: unknown-folder message tells operator how to inspect"
assert_eq "$([[ -e "$S16_DIR2_UNK" ]] && echo exists || echo absent)" "absent" "16f: target folder not created on unknown folder"

# 16g. No containers, but leftover volumes exist:
#      (i) labelled Arc volumes, (ii) unlabelled Arc volume (e.g. from restore.sh),
#      (iii) non-Arc volume labelled project=arc (e.g. arc_pgdata) -> non-Arc refusal, no volume rm.
S16_DIR2_VOL="${WORK_ROOT}/s16-arc-two-volumes"
: > "${S16_STATE}/docker.log"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_VOLUME_LS_LINES="$S16_VOLS_ALL" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_VOL" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16g: install.sh refuses when arc Compose volumes still exist after down"
assert_contains "$out" "existing Arc data volumes" "16g: volume refusal explains existing data volumes"
assert_contains "$out" "Running a fresh install here would generate new secrets" "16g: volume refusal uses neutral wording"
assert_contains "$out" "arc_player-one-home, arc_player-one-state, arc_fold-data" "16g: lists found volumes"
assert_contains "$out" "Nothing was changed." "16g: confirms nothing was changed"
assert_contains "$out" "docker volume rm arc_player-one-home arc_player-one-state arc_fold-data" "16g: names volume cleanup command"
assert_eq "$([[ -e "$S16_DIR2_VOL" ]] && echo exists || echo absent)" "absent" "16g: target folder not created when arc volumes exist"

# Unlabelled Arc volume (restore.sh creates volumes with bare `docker volume create`).
S16_DIR2_UNLAB="${WORK_ROOT}/s16-arc-two-unlabelled-vol"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_VOLUME_LS_UNLABELLED="$(printf 'arc_player-one-state\nrandom_other_volume')" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_UNLAB" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16g: install.sh refuses when an unlabelled Arc volume (arc_player-one-state) exists"
assert_contains "$out" "arc_player-one-state" "16g: names unlabelled Arc volume"
assert_not_contains "$out" "random_other_volume" "16g: ignores unrelated unlabelled volumes"
assert_eq "$([[ -e "$S16_DIR2_UNLAB" ]] && echo exists || echo absent)" "absent" "16g: target folder not created on unlabelled Arc volume"

# Unrelated project volume labelled com.docker.compose.project=arc (e.g. arc_pgdata).
S16_DIR2_OTHER_VOL="${WORK_ROOT}/s16-arc-two-other-vol"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_VOLUME_LS_LINES="arc_pgdata" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_OTHER_VOL" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16g: install.sh refuses when a non-Arc project=arc volume exists"
assert_contains "$out" 'another Compose project named "arc"' "16g: identifies non-Arc volume as another Compose project"
assert_contains "$out" "arc_pgdata" "16g: names non-Arc volume"
assert_not_contains "$out" "existing Arc data volumes" "16g: does not mislabel arc_pgdata as Arc data"
assert_not_contains "$out" "docker volume rm" "16g: does not emit destructive volume rm for non-Arc volumes"
assert_eq "$([[ -e "$S16_DIR2_OTHER_VOL" ]] && echo exists || echo absent)" "absent" "16g: target folder not created on non-Arc volume"

# 16h. Fail closed when `docker ps -a` or `docker volume ls` fails.
S16_DIR2_ERR="${WORK_ROOT}/s16-arc-two-err"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_RC=1 \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_ERR" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16h: fails closed when docker ps -a returns non-zero"
assert_contains "$out" 'could not check Docker for an existing "arc" Compose project' "16h: explains docker ps check failure"
assert_eq "$([[ -e "$S16_DIR2_ERR" ]] && echo exists || echo absent)" "absent" "16h: target folder not created on ps error"

set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_VOLUME_LS_RC=1 \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_ERR" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16h: fails closed when docker volume ls returns non-zero"
assert_eq "$([[ -e "$S16_DIR2_ERR" ]] && echo exists || echo absent)" "absent" "16h: target folder not created on volume ls error"

# 16i. Non-arc projects do not block install; sudo docker (USE_SUDO_DOCKER=1) still checks, refuses,
#      and prints `sudo docker` in command hints.
S16_DIR2_OTHER="${WORK_ROOT}/s16-arc-otherproj"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES="c9|running|otherapp|web|nginx:alpine|/srv/otherapp" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_OTHER" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "16i: non-arc Compose project containers do not block install"

# Sudo-only Docker daemon still detects and refuses an existing arc project in another folder.
S16_SUDO_BIN="${WORK_ROOT}/s16-sudo-bin"
S16_SUDO_STATE="${WORK_ROOT}/s16-sudo-state"
mkdir -p "$S16_SUDO_BIN" "$S16_SUDO_STATE"
cat > "${S16_SUDO_BIN}/docker" <<EOF
#!/usr/bin/env bash
set -euo pipefail
if [[ "\${STUB_S16_VIA_SUDO:-0}" != "1" ]]; then
  printf 'permission denied\n' >&2
  exit 1
fi
exec "${S16_BIN}/docker" "\$@"
EOF
cat > "${S16_SUDO_BIN}/sudo" <<EOF
#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "-n" ]]; then shift; fi
if [[ "\${1:-}" == "docker" ]]; then
  shift
  STUB_S16_VIA_SUDO=1 exec "${S16_SUDO_BIN}/docker" "\$@"
fi
exit 0
EOF
chmod +x "${S16_SUDO_BIN}/docker" "${S16_SUDO_BIN}/sudo"
S16_DIR2_SUDO="${WORK_ROOT}/s16-arc-two-sudo"
set +e
out="$(PATH="${S16_SUDO_BIN}:$PATH" STUB_DOCKER_STATE="$S16_SUDO_STATE" \
  STUB_DOCKER_PS_LINES="$S16_PS_STOPPED" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_SUDO" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16i: sudo-docker install still refuses second folder when arc exists"
assert_contains "$out" "$S16_DIR1" "16i: sudo-docker refusal names existing folder"
assert_contains "$out" "sudo docker compose down -v" "16i: sudo-docker refusal prints sudo docker in commands"
assert_contains "$out" "sudo docker compose up -d --force-recreate" "16i: sudo-docker refusal prints sudo docker in move hint"
assert_eq "$([[ -e "$S16_DIR2_SUDO" ]] && echo exists || echo absent)" "absent" "16i: target folder not created under sudo docker"

# 16j. Unrelated Compose project named `arc` (e.g. a folder named `arc` running nginx/postgres)
#      is refused plainly without claiming it is Arc or suggesting `down -v`.
S16_UNREL_DIR="${WORK_ROOT}/code/arc"
mkdir -p "$S16_UNREL_DIR"
S16_DIR2_UNREL="${WORK_ROOT}/s16-arc-two-unrel"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES="$(printf 'c1|running|arc|web|nginx:alpine|%s\nc2|running|arc|db|postgres:16|%s' "$S16_UNREL_DIR" "$S16_UNREL_DIR")" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_UNREL" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16j: refuses unrelated Compose project named arc"
assert_contains "$out" 'another Docker Compose project named "arc" (running)' "16j: identifies unrelated project accurately"
assert_contains "$out" "$S16_UNREL_DIR" "16j: names unrelated project folder"
assert_contains "$out" "Nothing was changed." "16j: confirms nothing was changed"
assert_not_contains "$out" "existing Arc installation" "16j: never misidentifies unrelated project as Arc"
assert_not_contains "$out" "down -v" "16j: never suggests down -v for unrelated project"
assert_eq "$([[ -e "$S16_DIR2_UNREL" ]] && echo exists || echo absent)" "absent" "16j: target folder not created"

# Unrelated Compose project in the SAME folder (no .env) is also refused without overwriting its compose file.
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES="$(printf 'c1|running|arc|web|nginx:alpine|%s' "$S16_UNREL_DIR")" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_UNREL_DIR" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16j: refuses unrelated Compose project named arc in the same folder without .env"
assert_contains "$out" 'another Docker Compose project named "arc"' "16j: same-folder unrelated project uses non-Arc wording"
assert_not_contains "$out" "down -v" "16j: same-folder unrelated project never suggests down -v"
assert_eq "$([[ -e "${S16_UNREL_DIR}/.env" ]] && echo exists || echo absent)" "absent" "16j: did not write .env into unrelated project folder"

# 16k. Windows paths (Docker Desktop shared with WSL2): working_dir and config_files fallback
#      preserve C:\... paths without prepending PWD and omit broken bash `cd 'C:\...'`.
S16_DIR2_WIN="${WORK_ROOT}/s16-arc-two-win"
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES='c1|running|arc|gateway|ghcr.io/1p-dev/arc/gateway:4.1.0|C:\Users\Alice\arc' \
  ARC_INSTALL_OS_OVERRIDE=wsl2 ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_WIN" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16k: refuses when existing Arc is in a Windows folder"
assert_contains "$out" 'C:\Users\Alice\arc' "16k: names Windows folder intact"
assert_contains "$out" "Windows PowerShell" "16k: gives Windows PowerShell guidance"
assert_contains "$out" "/mnt/c/Users/Alice/arc" "16k: includes WSL2 mount path hint"
assert_not_contains "$out" "cd 'C:" "16k: never emits broken bash cd 'C:...'"
assert_eq "$([[ -e "$S16_DIR2_WIN" ]] && echo exists || echo absent)" "absent" "16k: target folder not created"

# Windows config_files fallback when working_dir is empty.
set +e
out="$(PATH="${S16_BIN}:$PATH" STUB_DOCKER_STATE="$S16_STATE" \
  STUB_DOCKER_PS_LINES='c1|exited|arc|gateway|ghcr.io/1p-dev/arc/gateway:4.1.0|' \
  STUB_INSPECT_CONFIG_FILES='C:\Users\Alice\arc\docker-compose.yml' \
  ARC_INSTALL_OS_OVERRIDE=wsl2 ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" \
    --non-interactive --skip-smoke --no-voice "${PROV[@]}" \
    --dir "$S16_DIR2_WIN" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8082" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "16k: Windows config_files fallback derives C:\\Users\\Alice\\arc"
assert_contains "$out" 'C:\Users\Alice\arc' "16k: Windows config_files fallback names Windows folder"
assert_not_contains "$out" "cd 'C:" "16k: Windows config_files fallback never emits broken bash cd"

# 16l. --dry-run prints the collision check line without failing.
set +e
out="$(ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os linux --version v4.1.0 --install-docker \
    --non-interactive --dir "${WORK_ROOT}/s16-dry" "${PROV[@]}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "16l: --dry-run succeeds with collision check"
assert_contains "$out" "[dry-run] check Docker for an existing arc Compose project in another folder" "16l: --dry-run prints collision check step"

# ============================================================================
# 17. Host Docker isolation guard (unit suite can never reach real Docker)
# ============================================================================

echo "=== 17. Host Docker isolation guard ==="

# 17a. Default suite PATH omits host docker/sudo/container-runtime binaries and scrubs Docker env vars.
for _s17_cmd in docker docker-compose sudo colima brew podman systemctl service usermod; do
  if command -v "$_s17_cmd" >/dev/null 2>&1; then
    fail "17a: default suite PATH omits ${_s17_cmd}"
  else
    pass "17a: default suite PATH omits ${_s17_cmd}"
  fi
done
unset _s17_cmd
assert_eq "${DOCKER_HOST:-}" "" "17a: DOCKER_HOST is scrubbed in suite environment"
assert_eq "${DOCKER_CONTEXT:-}" "" "17a: DOCKER_CONTEXT is scrubbed in suite environment"

# 17b. Static guard: no non-comment line in installer-unit-test.sh puts system bin dirs in PATH=
#      or invokes hardcoded host docker/sudo/curl paths.
s17_bad_paths="$(awk '
  /^[[:space:]]*#/ { next }
  /(^|[^A-Za-z0-9_])[A-Z0-9_]*PATH=/ {
    if ($0 ~ /\/usr\/bin|\/usr\/local\/bin|\/opt\/homebrew\/bin|[:="\047 ]\/bin([^A-Za-z0-9_\/]|$)|\/sbin/) {
      printf "%d:%s\n", NR, $0
    }
  }
' "${BASH_SOURCE[0]}")"
assert_eq "$s17_bad_paths" "" "17b: installer-unit-test.sh has no PATH= referencing system bin directories"

s17_bad_bins="$(awk '
  /^[[:space:]]*#/ { next }
  $0 ~ ("/" "usr/bin/(docker|sudo|curl)") || $0 ~ ("/" "usr/local/bin/(docker|sudo)") || $0 ~ ("/" "opt/homebrew/bin/(docker|brew)") {
    printf "%d:%s\n", NR, $0
  }
' "${BASH_SOURCE[0]}")"
assert_eq "$s17_bad_bins" "" "17b: installer-unit-test.sh does not hardcode host docker/sudo/curl paths"

# 17c. Live tripwire proof: even when the caller PATH starts with host docker/sudo binaries
#      and sets DOCKER_HOST/DOCKER_CONTEXT, the isolation preamble strips them completely and
#      Section 7h runs entirely against its stubs without touching the tripwires.
S17_TRIPWIRE_BIN="${WORK_ROOT}/s17-tripwire-bin"
S17_TRIPWIRE_HIT="${WORK_ROOT}/s17-tripwire.hit"
S17_ISO_ROOT="${WORK_ROOT}/s17-iso-root"
S17_NOGRP_BIN="${WORK_ROOT}/s17-nogrp-bin"
S17_NOGRP_STATE="${WORK_ROOT}/s17-nogrp-state"
mkdir -p "$S17_TRIPWIRE_BIN" "$S17_ISO_ROOT" "$S17_NOGRP_BIN" "$S17_NOGRP_STATE"

for _tw in docker docker-compose sudo colima brew podman systemctl service usermod; do
  cat > "${S17_TRIPWIRE_BIN}/${_tw}" <<EOF
#!/usr/bin/env bash
printf 'TRIPWIRE_HIT %s %s\n' "${_tw}" "\$*" >> "${S17_TRIPWIRE_HIT}"
exit 99
EOF
  chmod +x "${S17_TRIPWIRE_BIN}/${_tw}"
done
unset _tw

cat > "${S17_NOGRP_BIN}/curl" <<'EOF'
#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == "https://get.docker.com" ]]; then
    out_file=""
    prev=""
    for a in "$@"; do
      if [[ "$prev" == "-o" ]]; then out_file="$a"; fi
      prev="$a"
    done
    printf '#!/bin/sh\necho "installing docker"\n' > "$out_file"
    exit 0
  fi
done
exec "${SAFE_SYS_BIN:?}/curl" "$@"
EOF
chmod +x "${S17_NOGRP_BIN}/curl"
make_docker_stub "${WORK_ROOT}/s17-tmpl-nogrp" "$S17_NOGRP_STATE"
cat > "${S17_NOGRP_BIN}/sudo" <<EOF
#!/usr/bin/env bash
if [[ "\$1" == "sh" && "\$2" == *get-docker.sh ]]; then
  cp "${WORK_ROOT}/s17-tmpl-nogrp/docker" "${S17_NOGRP_BIN}/docker"
  chmod +x "${S17_NOGRP_BIN}/docker"
  exit 0
fi
if [[ "\$1" == "usermod" ]]; then
  exit 1
fi
if [[ "\$1" == "docker" ]]; then
  shift
  exec "${S17_NOGRP_BIN}/docker" "\$@"
fi
exit 0
EOF
chmod +x "${S17_NOGRP_BIN}/sudo"

s17_iso_preamble="${WORK_ROOT}/s17-isolation.sh"
sed -n '/^# BEGIN_HOST_ISOLATION$/,/^# END_HOST_ISOLATION$/p' "${BASH_SOURCE[0]}" > "$s17_iso_preamble"
assert_contains "$(cat "$s17_iso_preamble")" "export PATH=" "17c: extracted host isolation preamble"

s17_runner="${WORK_ROOT}/s17-runner.sh"
cat > "$s17_runner" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
WORK_ROOT="$1"
# shellcheck source=/dev/null
source "$2"
if command -v docker >/dev/null 2>&1; then
  echo "LEAK: docker still reachable after isolation" >&2
  exit 91
fi
if command -v sudo >/dev/null 2>&1; then
  echo "LEAK: sudo still reachable after isolation" >&2
  exit 92
fi
if [[ -n "${DOCKER_HOST:-}" || -n "${DOCKER_CONTEXT:-}" ]]; then
  echo "LEAK: Docker env vars survived isolation" >&2
  exit 93
fi
PATH="${3}:${SAFE_SYS_BIN}" USER=alice STUB_DOCKER_STATE="$4" \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "$5" --non-interactive --install-docker --skip-smoke --no-voice \
    --fold-gemini-key-file "$6" \
    --dir "$7" --tarball-url "file://$8" --password-file "$9"
EOF
chmod +x "$s17_runner"

set +e
out="$(PATH="${S17_TRIPWIRE_BIN}:${SAFE_SYS_BIN}" \
  DOCKER_HOST="tcp://127.0.0.1:2375" DOCKER_CONTEXT="host-vm" \
  bash "$s17_runner" \
    "$S17_ISO_ROOT" "$s17_iso_preamble" "$S17_NOGRP_BIN" "$S17_NOGRP_STATE" \
    "${DEPLOY_DIR}/install.sh" "$DEFAULT_GEMINI_KEY_FILE" \
    "${WORK_ROOT}/s17-inst-nogrp" "$TGZ_410" "$PW_FILE" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "17c: isolated 7h flow succeeds even when caller PATH leads with host docker/sudo"
assert_eq "$([[ -e "$S17_TRIPWIRE_HIT" ]] && cat "$S17_TRIPWIRE_HIT" || echo none)" "none" "17c: host tripwire docker/sudo/runtime binaries were never invoked"
assert_eq "$([[ -x "${S17_NOGRP_BIN}/docker" ]] && echo installed || echo missing)" "installed" "17c: stub get-docker.sh installed stub docker"
assert_contains "$(cat "${S17_NOGRP_STATE}/docker.log")" "compose pull" "17c: stub docker ran compose pull"
assert_contains "$(cat "${S17_NOGRP_STATE}/docker.log")" "compose up -d" "17c: stub docker ran compose up -d"
assert_not_contains "$out" "You have been added to the docker group" "17c: failed usermod does not claim user was added"
assert_contains "$out" "Could not add your user to the docker group automatically" "17c: failed usermod prints honest fallback"

# ============================================================================
# 18. install.sh --dry-run without --version resolves the latest release
# ============================================================================
S18_BIN="${WORK_ROOT}/s18-bin"
mkdir -p "$S18_BIN"
cat > "${S18_BIN}/curl" <<'STUBCURL'
#!/usr/bin/env bash
set -euo pipefail
if [[ "${S18_CURL_FAIL:-0}" == "1" ]]; then
  exit 22
fi
printf '{"tag_name":"v4.9.9"}\n'
STUBCURL
chmod +x "${S18_BIN}/curl"

# 18a. Piped --dry-run (no SCRIPT_DIR, no --version, no --api-base-url) resolves latest release instead of fixed 4.1.0.
set +e
out="$(PATH="${S18_BIN}:${PATH}" ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  bash -s -- --dry-run --os linux --install-docker --non-interactive --dir "${WORK_ROOT}/s18-piped" "${PROV[@]}" < "${DEPLOY_DIR}/install.sh" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "18a: piped --dry-run without --version succeeds when latest release lookup works"
assert_contains "$out" "Arc installer (v4.9.9)" "18a: piped --dry-run prints resolved latest release in banner"
assert_contains "$out" "ARC_VERSION=4.9.9" "18a: piped --dry-run prints resolved latest release in .env plan"
assert_not_contains "$out" "ARC_VERSION=4.1.0" "18a: piped --dry-run does not print hardcoded 4.1.0"

# 18b. Local checkout --dry-run without --version also resolves latest release rather than stale versions.env.
set +e
out="$(PATH="${S18_BIN}:${PATH}" ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os linux --install-docker --non-interactive --dir "${WORK_ROOT}/s18-local" "${PROV[@]}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "18b: local --dry-run without --version succeeds when latest release lookup works"
assert_contains "$out" "Arc installer (v4.9.9)" "18b: local --dry-run prints resolved latest release"
assert_contains "$out" "ARC_VERSION=4.9.9" "18b: local --dry-run writes resolved latest release in plan"

# 18c. When latest release lookup fails during --dry-run without --version, fail honestly instead of faking 4.1.0.
set +e
out="$(PATH="${S18_BIN}:${PATH}" S18_CURL_FAIL=1 ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  bash -s -- --dry-run --os linux --install-docker --non-interactive --dir "${WORK_ROOT}/s18-fail" "${PROV[@]}" < "${DEPLOY_DIR}/install.sh" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "18c: --dry-run without --version fails when latest release lookup fails"
assert_contains "$out" "Could not check the latest Arc release from GitHub" "18c: failure names release lookup"

# ============================================================================
# 17. restore.sh streams archives over stdin with no host /src bind mount
# ============================================================================
echo "=== 17. restore.sh stdin streaming (no host /src bind mount) ==="

# 17a. Clean restore succeeds when host /src bind mounts are forbidden (simulating containerised restore)
cp "${BACKUP_DIR}/.env" "${INSTALL_DIR}/.env"
chmod 600 "${INSTALL_DIR}/.env"
printf 'mutated-before-stream-restore\n' > "${UPG_STATE}/volumes/arc_player-one-state/vault.db"
printf 'mutated-wal\n' > "${UPG_STATE}/volumes/arc_fold-data/fold.db-wal"
printf 'fold_changed2_beforestream\n' > "${UPG_STATE}/volumes/arc_fold-secret/token" # secret-scan-ok: fake test value
: > "${UPG_STATE}/docker.log"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" STUB_FORBID_HOST_SRC_MOUNT=1 \
  "${DEPLOY_DIR}/restore.sh" "$BACKUP_DIR" --dir "$INSTALL_DIR" --yes --skip-smoke 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "17a: restore.sh succeeds with STUB_FORBID_HOST_SRC_MOUNT=1"
assert_contains "$out" "Restore complete. Arc v4.1.0 is running at:" "17a: streamed restore reports completion"
assert_eq "$(cat "${UPG_STATE}/volumes/arc_player-one-state/vault.db")" "sqlite-v1" "17a: streamed restore restores vault.db"
assert_eq "$(cat "${UPG_STATE}/volumes/arc_fold-data/fold.db-wal")" "wal-v1" "17a: streamed restore restores fold.db-wal"
assert_eq "$(cat "${UPG_STATE}/volumes/arc_fold-secret/token")" "fold_abcd1234_faketoken" "17a: streamed restore restores fold-secret" # secret-scan-ok: fake test value
assert_contains "$(cat "${UPG_STATE}/docker.log")" "run --rm -i " "17a: restore invokes docker run with -i for stdin streaming"
assert_contains "$(cat "${UPG_STATE}/docker.log")" "tar tzf -" "17a: pre-verify reads archive from stdin"
assert_contains "$(cat "${UPG_STATE}/docker.log")" "tar xzf - -C /dst" "17a: volume extract reads archive from stdin"
assert_not_contains "$(cat "${UPG_STATE}/docker.log")" ":/src:ro" "17a: restore never bind-mounts backup directory to /src:ro"

# 17b. Corrupt archive still fails pre-verify over stdin before stopping live stack
S17_BAD_TAR="${WORK_ROOT}/s17-bad-tar"
cp -a "$BACKUP_DIR" "$S17_BAD_TAR"
printf 'corrupted-stream-bytes\n' > "${S17_BAD_TAR}/player-one-state.tar.gz"
(cd "$S17_BAD_TAR" && sha256sum ./*.tar.gz .env docker-compose.yml versions.env manifest.env > SHA256SUMS)
: > "${UPG_STATE}/docker.log"
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" STUB_FORBID_HOST_SRC_MOUNT=1 \
  "${DEPLOY_DIR}/restore.sh" "$S17_BAD_TAR" --dir "$INSTALL_DIR" --yes --skip-smoke 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "17b: corrupt archive fails stdin pre-verify"
assert_contains "$out" 'archive "player-one-state.tar.gz" failed integrity test' "17b: reports failing archive name"
assert_not_contains "$(cat "${UPG_STATE}/docker.log")" "stop" "17b: aborts before stopping live stack"

# ============================================================================
# 18. Containerised Windows helper mode (ARC_IN_CONTAINER=1)
# ============================================================================
echo "=== 18. Containerised Windows helper mode (ARC_IN_CONTAINER=1) ==="

S18_STATE="${WORK_ROOT}/s18-state"
S18_DIR="${WORK_ROOT}/s18-win-inst"
mkdir -p "$S18_STATE"

# 18a. Fresh install with ARC_IN_CONTAINER=1 prints Windows upgrade steps and Docker Desktop
#      sign-in note on separate lines, with no && and no ./upgrade.sh.
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" \
  ARC_IN_CONTAINER=1 ARC_HOST_DIR='C:\Users\alice\arc' \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --non-interactive --no-voice --skip-smoke "${PROV[@]}" \
    --dir "$S18_DIR" --tarball-url "file://${TGZ_410}" \
    --username "alice" --password-file "$PW_FILE" --url "http://localhost:8080" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "18a: install.sh succeeds with ARC_IN_CONTAINER=1"
assert_contains "$out" "Arc v4.1.0 is running at: http://localhost:8080" "18a: prints Windows URL"
assert_contains "$out" 'cd "C:\Users\alice\arc"' "18a: prints Windows host folder path"
assert_contains "$out" '.\upgrade.cmd <new-version>' "18a: prints Windows upgrade.cmd line"
assert_contains "$out" '"Start Docker Desktop when you sign in to your computer"' "18a: tells user to enable Docker Desktop sign-in start"
assert_contains "$out" "only after somebody has signed in to Windows." "18a: notes Arc restarts only after Windows sign-in"
assert_not_contains "$out" "&&" "18a: Windows closing text contains no &&"
assert_not_contains "$out" "./upgrade.sh" "18a: Windows closing text does not suggest ./upgrade.sh"

# 18b. Re-running install.sh on an existing install in container mode prints two-line
#      Windows upgrade hint with no && and no ./upgrade.sh.
set +e
out="$(PATH="${UPG_BIN}:$PATH" STUB_DOCKER_STATE="$UPG_STATE" \
  ARC_IN_CONTAINER=1 ARC_HOST_DIR='C:\Users\alice\arc' \
  ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --non-interactive --skip-smoke --version v4.2.0 \
    --dir "$S18_DIR" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "18b: re-run install.sh with ARC_IN_CONTAINER=1 exits 0"
assert_contains "$out" 'cd "C:\Users\alice\arc"' "18b: re-run hint shows Windows host dir"
assert_contains "$out" '.\upgrade.cmd v4.2.0' "18b: re-run hint shows Windows upgrade.cmd with target version"
assert_not_contains "$out" "&&" "18b: re-run hint contains no &&"
assert_not_contains "$out" "./upgrade.sh" "18b: re-run hint does not suggest ./upgrade.sh"

# 18c. check_fold_ollama keeps host.docker.internal inside container mode and rewrites to
#      127.0.0.1 on native hosts.
out="$(ARC_IN_CONTAINER=1 ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os linux --version v4.1.0 --install-docker --non-interactive \
    --dir "${WORK_ROOT}/s18-ollama-container" --fold-ollama-url "http://host.docker.internal:11434" 2>&1)"
assert_contains "$out" "http://host.docker.internal:11434/api/tags" "18c: container mode checks Ollama via host.docker.internal"
assert_not_contains "$out" "http://127.0.0.1:11434/api/tags" "18c: container mode does not rewrite host.docker.internal to 127.0.0.1"

out="$(env -u ARC_IN_CONTAINER ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os linux --version v4.1.0 --install-docker --non-interactive \
    --dir "${WORK_ROOT}/s18-ollama-host" --fold-ollama-url "http://host.docker.internal:11434" 2>&1)"
assert_contains "$out" "http://127.0.0.1:11434/api/tags" "18c: non-container mode still rewrites host.docker.internal to 127.0.0.1"

# 18d. Native Windows shells are still refused directly by install.sh.
set +e
out="$("${DEPLOY_DIR}/install.sh" --dry-run --os windows --version v4.1.0 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "18d: install.sh still refuses native Windows shells directly"
assert_contains "$out" "wsl --install" "18d: native Windows refusal keeps WSL2 guidance"
assert_not_contains "$out" "install.ps1" "18d: native Windows refusal does not mention install.ps1"

# 18e. smoke-check.sh with ARC_IN_CONTAINER=1 probes host.docker.internal for both
#      Arc HTTP and Traefik port 8081 dashboard check.
S18_SMK_DIR="${WORK_ROOT}/s18-smoke"
S18_SMK_BIN="${WORK_ROOT}/s18-smoke-bin"
mkdir -p "$S18_SMK_DIR" "$S18_SMK_BIN"
cp "${DEPLOY_DIR}/smoke-check.sh" "${DEPLOY_DIR}/docker-compose.yml" "$S18_SMK_DIR/"
printf 'HTTP_PORT=8080\n' > "${S18_SMK_DIR}/.env"
cat > "${S18_SMK_BIN}/curl" <<'S18CURL'
#!/usr/bin/env bash
out_file="" hdr_file="" fmt="" url=""
while (( $# > 0 )); do
  case "$1" in
    -o) out_file="$2"; shift 2 ;;
    -D) hdr_file="$2"; shift 2 ;;
    -w) fmt="$2"; shift 2 ;;
    --max-time) shift 2 ;;
    -*) shift ;;
    *) url="$1"; shift ;;
  esac
done
printf '%s\n' "$url" >> "${S18_CURL_LOG:?}"
case "$url" in
  *:8081/api/rawdata)
    if [[ "${STUB_DASH_EXPOSED:-0}" == "1" ]]; then
      printf '{}'
      exit 0
    fi
    exit 7
    ;;
  */health) body='{"ok":true}'; code=200 ;;
  */) body='<div id="root"></div>'; code=200 ;;
  *) body='{}'; code=401 ;;
esac
if [[ -n "$hdr_file" ]]; then
  printf 'Content-Security-Policy: default-src self\r\nX-Content-Type-Options: nosniff\r\n' > "$hdr_file"
fi
if [[ -n "$out_file" && "$out_file" != /dev/null ]]; then
  printf '%s' "$body" > "$out_file"
fi
fmt="${fmt//'%{http_code}'/$code}"
fmt="${fmt//'%{content_type}'/application/json}"
printf '%s' "$fmt"
S18CURL
chmod +x "${S18_SMK_BIN}/curl"

: > "${S18_STATE}/curl-18e.log"
set +e
# A BASE_URL in the caller's environment (such as Vitest's BASE_URL=/) would override SMOKE_HOST.
out="$(env -u BASE_URL PATH="${S18_SMK_BIN}:$PATH" S18_CURL_LOG="${S18_STATE}/curl-18e.log" \
  ARC_IN_CONTAINER=1 SMOKE_CHECK_DOCKER=0 SMOKE_TIMEOUT_S=1 \
  "${S18_SMK_DIR}/smoke-check.sh" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "18e: smoke-check.sh passes with ARC_IN_CONTAINER=1 when 8081 is closed"
assert_contains "$(cat "${S18_STATE}/curl-18e.log")" "http://host.docker.internal:8080/health" "18e: smoke-check probes host.docker.internal for /health"
assert_contains "$(cat "${S18_STATE}/curl-18e.log")" "http://host.docker.internal:8081/api/rawdata" "18e: smoke-check probes host.docker.internal:8081 for Traefik dashboard"
assert_not_contains "$(cat "${S18_STATE}/curl-18e.log")" "localhost:8080" "18e: container mode does not probe localhost:8080"
assert_not_contains "$(cat "${S18_STATE}/curl-18e.log")" "127.0.0.1:8081" "18e: container mode does not probe 127.0.0.1:8081"

: > "${S18_STATE}/curl-18e-dash.log"
set +e
out="$(env -u BASE_URL PATH="${S18_SMK_BIN}:$PATH" S18_CURL_LOG="${S18_STATE}/curl-18e-dash.log" \
  ARC_IN_CONTAINER=1 STUB_DASH_EXPOSED=1 SMOKE_CHECK_DOCKER=0 SMOKE_TIMEOUT_S=1 \
  "${S18_SMK_DIR}/smoke-check.sh" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "18e: smoke-check.sh fails in container mode when host.docker.internal:8081 answers"
assert_contains "$out" "Traefik insecure dashboard appears reachable on host.docker.internal:8081" "18e: reports exposed Traefik dashboard on host.docker.internal:8081"

# 18f. ARC_IN_CONTAINER=1 inside .env (without shell env) is ignored by smoke-check.sh.
printf 'ARC_IN_CONTAINER=1\n' >> "${S18_SMK_DIR}/.env"
: > "${S18_STATE}/curl-18f.log"
set +e
out="$(env -u BASE_URL -u ARC_IN_CONTAINER PATH="${S18_SMK_BIN}:$PATH" S18_CURL_LOG="${S18_STATE}/curl-18f.log" \
  SMOKE_CHECK_DOCKER=0 SMOKE_TIMEOUT_S=1 \
  "${S18_SMK_DIR}/smoke-check.sh" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "0" "18f: smoke-check.sh succeeds when ARC_IN_CONTAINER=1 is only in .env"
assert_contains "$(cat "${S18_STATE}/curl-18f.log")" "http://localhost:8080/health" "18f: ignores ARC_IN_CONTAINER in .env and keeps localhost"
assert_contains "$(cat "${S18_STATE}/curl-18f.log")" "http://127.0.0.1:8081/api/rawdata" "18f: ignores ARC_IN_CONTAINER in .env and keeps 127.0.0.1:8081"
assert_not_contains "$(cat "${S18_STATE}/curl-18f.log")" "host.docker.internal" "18f: .env cannot redirect smoke-check to host.docker.internal"

# 18g. Memory check refusal in container mode explains .wslconfig and wsl --shutdown on Windows.
set +e
out="$(ARC_IN_CONTAINER=1 ARC_INSTALL_MEM_MIB_OVERRIDE=4096 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os linux --version v4.1.0 --non-interactive \
    --dir "${WORK_ROOT}/s18-low-ram" "${PROV[@]}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "18g: low-memory preflight refuses in container mode"
assert_contains "$out" "Memory check failed: found 4 GB RAM inside Docker; Arc requires at least 8 GB." "18g: names Docker RAM deficit"
assert_contains "$out" '%USERPROFILE%\.wslconfig' "18g: names .wslconfig on Windows"
assert_contains "$out" "wsl --shutdown" "18g: names wsl --shutdown"
assert_not_contains "$out" "--force-preflight" "18g: does not suggest --force-preflight for irm | iex"
assert_not_contains "$out" "&&" "18g: memory refusal text contains no &&"

# 18h. Non-container memory check refusal keeps --force-preflight guidance unchanged.
set +e
out="$(env -u ARC_IN_CONTAINER ARC_INSTALL_MEM_MIB_OVERRIDE=4096 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
  "${DEPLOY_DIR}/install.sh" --dry-run --os linux --version v4.1.0 --non-interactive \
    --dir "${WORK_ROOT}/s18-low-ram-host" "${PROV[@]}" 2>&1)"
rc=$?
set -e
assert_eq "$rc" "1" "18h: non-container low-memory preflight still refuses"
assert_contains "$out" "--force-preflight" "18h: non-container refusal keeps --force-preflight"

# ============================================================================
# 19. Hand-started voice-bot profile in upgrade.sh and smoke-check.sh warning
# ============================================================================
echo "=== 19. Hand-started voice-bot profile and smoke-check warning ==="

S19_BIN="${WORK_ROOT}/s19-bin"
S19_INNER_BIN="${WORK_ROOT}/s19-inner-bin"
S19_STATE="${WORK_ROOT}/s19-state"
mkdir -p "$S19_BIN"
make_docker_stub "$S19_INNER_BIN" "$S19_STATE"
mkdir -p \
  "${S19_STATE}/volumes/arc_player-one-home/vault-keys" \
  "${S19_STATE}/volumes/arc_player-one-state" \
  "${S19_STATE}/volumes/arc_fold-data" \
  "${S19_STATE}/volumes/arc_qdrant-data"
printf '{"key":"v1"}\n' > "${S19_STATE}/volumes/arc_player-one-home/vault-keys/keyring.json"
printf 'sqlite-v1\n' > "${S19_STATE}/volumes/arc_player-one-state/vault.db"
printf 'fold-v1\n' > "${S19_STATE}/volumes/arc_fold-data/fold.db"
printf 'vec-v1\n' > "${S19_STATE}/volumes/arc_qdrant-data/collection.bin"

cat > "${S19_BIN}/docker" <<EOF
#!/usr/bin/env bash
set -euo pipefail
if [[ "\${1:-}" == "compose" ]]; then
  printf 'COMPOSE_PROFILES=%s | %s\n' "\${COMPOSE_PROFILES-<unset>}" "\$*" >> "${S19_STATE}/compose-calls.log"
  if [[ "\$*" == *"ps --services --status running"* ]]; then
    printf '%s\n' traefik ui gateway search-indexer fold qdrant
    if [[ "\${STUB_VOICE_RUNNING:-0}" == "1" ]] && [[ "\$*" == *"--profile voice-bot"* || ",\${COMPOSE_PROFILES:-}," == *,voice-bot,* ]]; then
      printf '%s\n' voice-bot
    fi
    exit 0
  fi
fi
exec "${S19_INNER_BIN}/docker" "\$@"
EOF
chmod +x "${S19_BIN}/docker"

s19_make_install() {
  local dir="$1"
  local extra_env="${2:-}"
  rm -rf "$dir"
  mkdir -p "$dir"
  cp "${DEPLOY_DIR}/docker-compose.yml" "${DEPLOY_DIR}/upgrade.sh" "${DEPLOY_DIR}/restore.sh" "${DEPLOY_DIR}/smoke-check.sh" "$dir/"
  chmod +x "${dir}/upgrade.sh" "${dir}/restore.sh" "${dir}/smoke-check.sh"
  cat > "${dir}/versions.env" <<'EOF'
ARC_VERSION=4.1.0
FOLD_VERSION=0.6.4
QDRANT_IMAGE=qdrant/qdrant:v1.13.6
TRAEFIK_IMAGE=traefik:v3.6.25
EOF
  (
    umask 077
    cat > "${dir}/.env" <<'EOF'
ARC_VERSION=4.1.0
PLAYER_ONE_PUBLIC_URL=http://localhost:8080
OLLAMA_URL=http://host.docker.internal:11434
FOLD_VERSION=0.6.4
QDRANT_IMAGE=qdrant/qdrant:v1.13.6
TRAEFIK_IMAGE=traefik:v3.6.25
EOF
    if [[ -n "$extra_env" ]]; then
      printf '%s\n' "$extra_env" >> "${dir}/.env"
    fi
    chmod 600 "${dir}/.env"
  )
}

# 19a. Hand-started voice-bot without backup: uses COMPOSE_PROFILES=voice-bot for this run only, never writes .env.
S19_NOBKP_DIR="${WORK_ROOT}/s19-nobkp"
s19_make_install "$S19_NOBKP_DIR"
: > "${S19_STATE}/compose-calls.log"
: > "${S19_STATE}/docker.log"
set +e
out="$(env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE -u PLAYER_ONE_VOICE_BOT_IMAGE \
  PATH="${S19_BIN}:$PATH" STUB_DOCKER_STATE="$S19_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_VOICE_RUNNING=1 \
  "${S19_NOBKP_DIR}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
s19_log="$(cat "${S19_STATE}/compose-calls.log")"
s19_pull_line="$(grep ' pull$' <<< "$s19_log" | head -n 1 || true)"
s19_up_line="$(grep ' up -d$' <<< "$s19_log" | head -n 1 || true)"
assert_eq "$rc" "0" "19a: upgrade without backup succeeds with hand-started voice-bot"
assert_contains "$s19_log" "COMPOSE_PROFILES=<unset> | compose --profile voice-bot ps --services --status running" "19a: probes running voice-bot with --profile voice-bot"
assert_contains "$s19_pull_line" "COMPOSE_PROFILES=voice-bot | compose " "19a: pull receives COMPOSE_PROFILES=voice-bot"
assert_not_contains "$s19_pull_line" "--profile" "19a: pull does not pass --profile flags"
assert_eq "$s19_up_line" "COMPOSE_PROFILES=voice-bot | compose up -d" "19a: up -d receives COMPOSE_PROFILES=voice-bot without --profile"
assert_contains "$out" "Note: voice-bot is running but not in .env; including it for this run only (put COMPOSE_PROFILES=voice-bot in .env to keep it)." "19a: prints one-line note with COMPOSE_PROFILES=voice-bot"
assert_eq "$(grep -cF "put COMPOSE_PROFILES=voice-bot in .env" <<< "$out" || true)" "1" "19a: prints voice-bot note once"
assert_contains "$(cat "${S19_NOBKP_DIR}/.env")" "ARC_VERSION=4.2.0" "19a: updates ARC_VERSION in .env"
assert_not_contains "$(cat "${S19_NOBKP_DIR}/.env")" "COMPOSE_PROFILES=" "19a: never writes COMPOSE_PROFILES to .env"

# 19b(i). Hand-started voice-bot with backup: pull, stop, and start include voice-bot; .env stays unchanged for profiles.
S19_BKP_DIR="${WORK_ROOT}/s19-bkp"
s19_make_install "$S19_BKP_DIR"
: > "${S19_STATE}/compose-calls.log"
: > "${S19_STATE}/docker.log"
set +e
out="$(env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE -u PLAYER_ONE_VOICE_BOT_IMAGE \
  PATH="${S19_BIN}:$PATH" STUB_DOCKER_STATE="$S19_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_VOICE_RUNNING=1 STUB_PS_IDS="arc-gateway-1 arc-voice-bot-1" \
  "${S19_BKP_DIR}/upgrade.sh" v4.2.0 --backup --backup-dir "${WORK_ROOT}/s19-bkp-out" --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
s19_log="$(cat "${S19_STATE}/compose-calls.log")"
s19_pull_line="$(grep ' pull$' <<< "$s19_log" | head -n 1 || true)"
s19_stop_line="$(grep ' voice-bot stop$' <<< "$s19_log" | head -n 1 || true)"
s19_up_line="$(grep ' up -d$' <<< "$s19_log" | head -n 1 || true)"
assert_eq "$rc" "0" "19b(i): upgrade with backup succeeds with hand-started voice-bot"
assert_contains "$s19_pull_line" "COMPOSE_PROFILES=voice-bot | compose " "19b(i): pull receives COMPOSE_PROFILES=voice-bot"
assert_not_contains "$s19_pull_line" "--profile" "19b(i): pull does not pass --profile flags"
assert_contains "$s19_stop_line" "COMPOSE_PROFILES=voice-bot | compose " "19b(i): stop runs with COMPOSE_PROFILES=voice-bot"
assert_eq "$s19_up_line" "COMPOSE_PROFILES=voice-bot | compose up -d" "19b(i): up -d restarts voice-bot after backup"
assert_eq "$(grep -cF "put COMPOSE_PROFILES=voice-bot in .env" <<< "$out" || true)" "1" "19b(i): prints voice-bot note once"
assert_not_contains "$(cat "${S19_BKP_DIR}/.env")" "COMPOSE_PROFILES=" "19b(i): backup upgrade never writes COMPOSE_PROFILES to .env"

# 19b(ii). Failure restart after backup stop keeps existing profiles plus voice-bot.
S19_FAIL_DIR="${WORK_ROOT}/s19-fail"
s19_make_install "$S19_FAIL_DIR" "COMPOSE_PROFILES=extra"
: > "${S19_STATE}/compose-calls.log"
: > "${S19_STATE}/docker.log"
set +e
out="$(env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE -u PLAYER_ONE_VOICE_BOT_IMAGE \
  PATH="${S19_BIN}:$PATH" STUB_DOCKER_STATE="$S19_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_VOICE_RUNNING=1 STUB_PS_IDS="arc-gateway-1" STUB_EXIT_137_CID="arc-gateway-1" \
  "${S19_FAIL_DIR}/upgrade.sh" v4.2.0 --backup --backup-dir "${WORK_ROOT}/s19-bkp-fail" --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
s19_log="$(cat "${S19_STATE}/compose-calls.log")"
assert_eq "$rc" "1" "19b(ii): unclean stop aborts backup"
assert_contains "$s19_log" "COMPOSE_PROFILES=extra,voice-bot | compose up -d" "19b(ii): failure restart preserves extra and voice-bot"
assert_eq "$(grep '^COMPOSE_PROFILES=' "${S19_FAIL_DIR}/.env" || true)" "COMPOSE_PROFILES=extra" "19b(ii): .env keeps COMPOSE_PROFILES=extra unchanged"

# 19b(iii). Signal restart during backup keeps existing profiles plus voice-bot.
S19_SIG_DIR="${WORK_ROOT}/s19-sig"
s19_make_install "$S19_SIG_DIR" "COMPOSE_PROFILES=extra"
: > "${S19_STATE}/compose-calls.log"
: > "${S19_STATE}/docker.log"
env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE -u PLAYER_ONE_VOICE_BOT_IMAGE \
  PATH="${S19_BIN}:$PATH" STUB_DOCKER_STATE="$S19_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_VOICE_RUNNING=1 STUB_PS_IDS="arc-gateway-1" STUB_RUN_SLEEP=2 \
  "${S19_SIG_DIR}/upgrade.sh" v4.2.0 --backup --backup-dir "${WORK_ROOT}/s19-bkp-sig" --skip-smoke \
  --tarball-url "file://${TGZ_420}" > "${WORK_ROOT}/s19-sig.out" 2>&1 </dev/null &
s19_pid=$!
for _ in $(seq 1 300); do
  grep -q 'tar czf' "${S19_STATE}/docker.log" 2>/dev/null && break
  sleep 0.1
done
kill -TERM "$s19_pid" 2>/dev/null || true
set +e
wait "$s19_pid"
rc=$?
set -e
s19_log="$(cat "${S19_STATE}/compose-calls.log")"
assert_eq "$rc" "130" "19b(iii): TERM during backup exits 130"
assert_contains "$s19_log" "COMPOSE_PROFILES=extra,voice-bot | compose up -d" "19b(iii): signal restart preserves extra and voice-bot"
assert_eq "$(grep '^COMPOSE_PROFILES=' "${S19_SIG_DIR}/.env" || true)" "COMPOSE_PROFILES=extra" "19b(iii): .env keeps COMPOSE_PROFILES=extra unchanged"

# 19c(i). Another profile already listed in .env: combined value keeps both without --profile flags.
S19_EXTRA_DIR="${WORK_ROOT}/s19-extra"
s19_make_install "$S19_EXTRA_DIR" "COMPOSE_PROFILES=extra"
: > "${S19_STATE}/compose-calls.log"
: > "${S19_STATE}/docker.log"
set +e
out="$(env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE -u PLAYER_ONE_VOICE_BOT_IMAGE \
  PATH="${S19_BIN}:$PATH" STUB_DOCKER_STATE="$S19_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_VOICE_RUNNING=1 \
  "${S19_EXTRA_DIR}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
s19_log="$(cat "${S19_STATE}/compose-calls.log")"
s19_pull_line="$(grep ' pull$' <<< "$s19_log" | head -n 1 || true)"
s19_up_line="$(grep ' up -d$' <<< "$s19_log" | head -n 1 || true)"
assert_eq "$rc" "0" "19c(i): upgrade succeeds when .env already lists another profile"
assert_contains "$out" "put COMPOSE_PROFILES=extra,voice-bot in .env" "19c(i): note names existing profile plus voice-bot"
assert_contains "$s19_pull_line" "COMPOSE_PROFILES=extra,voice-bot | compose " "19c(i): pull keeps extra and adds voice-bot"
assert_not_contains "$s19_pull_line" "--profile" "19c(i): pull does not pass --profile flags"
assert_eq "$s19_up_line" "COMPOSE_PROFILES=extra,voice-bot | compose up -d" "19c(i): up -d keeps extra and adds voice-bot without --profile"
assert_eq "$(grep '^COMPOSE_PROFILES=' "${S19_EXTRA_DIR}/.env" || true)" "COMPOSE_PROFILES=extra" "19c(i): .env keeps COMPOSE_PROFILES=extra unchanged"

# 19c(ii). voice-bot already listed alongside another profile in .env: no override and no note.
S19_LISTED_DIR="${WORK_ROOT}/s19-listed"
s19_make_install "$S19_LISTED_DIR" "COMPOSE_PROFILES=extra,voice-bot"
: > "${S19_STATE}/compose-calls.log"
: > "${S19_STATE}/docker.log"
set +e
out="$(env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE -u PLAYER_ONE_VOICE_BOT_IMAGE \
  PATH="${S19_BIN}:$PATH" STUB_DOCKER_STATE="$S19_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_VOICE_RUNNING=1 \
  "${S19_LISTED_DIR}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
s19_log="$(cat "${S19_STATE}/compose-calls.log")"
s19_pull_line="$(grep ' pull$' <<< "$s19_log" | head -n 1 || true)"
s19_up_line="$(grep ' up -d$' <<< "$s19_log" | head -n 1 || true)"
assert_eq "$rc" "0" "19c(ii): upgrade succeeds when .env already includes voice-bot"
assert_not_contains "$out" "not in .env" "19c(ii): prints no note when voice-bot is already in .env"
assert_contains "$s19_pull_line" "COMPOSE_PROFILES=<unset> | compose " "19c(ii): pull leaves COMPOSE_PROFILES unset for .env"
assert_eq "$s19_up_line" "COMPOSE_PROFILES=<unset> | compose up -d" "19c(ii): up -d leaves COMPOSE_PROFILES unset for .env"

# 19d. Voice off: no COMPOSE_PROFILES override and no note.
S19_OFF_DIR="${WORK_ROOT}/s19-off"
s19_make_install "$S19_OFF_DIR"
: > "${S19_STATE}/compose-calls.log"
: > "${S19_STATE}/docker.log"
set +e
out="$(env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE -u PLAYER_ONE_VOICE_BOT_IMAGE \
  PATH="${S19_BIN}:$PATH" STUB_DOCKER_STATE="$S19_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_VOICE_RUNNING=0 \
  "${S19_OFF_DIR}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
s19_log="$(cat "${S19_STATE}/compose-calls.log")"
s19_pull_line="$(grep ' pull$' <<< "$s19_log" | head -n 1 || true)"
s19_up_line="$(grep ' up -d$' <<< "$s19_log" | head -n 1 || true)"
assert_eq "$rc" "0" "19d: upgrade succeeds with voice off"
assert_not_contains "$out" "not in .env" "19d: prints no voice-bot note when voice is off"
assert_contains "$s19_pull_line" "COMPOSE_PROFILES=<unset> | compose " "19d: pull leaves COMPOSE_PROFILES unset when voice is off"
assert_eq "$s19_up_line" "COMPOSE_PROFILES=<unset> | compose up -d" "19d: up -d leaves COMPOSE_PROFILES unset when voice is off"
assert_not_contains "$(cat "${S19_OFF_DIR}/.env")" "COMPOSE_PROFILES=" "19d: .env remains without COMPOSE_PROFILES"

# 19e. Dry run with hand-started voice-bot changes nothing (no pull, stop, up, or .env edit).
S19_DRY_DIR="${WORK_ROOT}/s19-dry"
s19_make_install "$S19_DRY_DIR" "COMPOSE_PROFILES=extra"
s19_dry_sha_before="$(sha256sum "${S19_DRY_DIR}/.env" | awk '{print $1}')"
: > "${S19_STATE}/compose-calls.log"
: > "${S19_STATE}/docker.log"
set +e
out="$(env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE -u PLAYER_ONE_VOICE_BOT_IMAGE \
  PATH="${S19_BIN}:$PATH" STUB_DOCKER_STATE="$S19_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_VOICE_RUNNING=1 \
  "${S19_DRY_DIR}/upgrade.sh" v4.2.0 --backup --dry-run --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
s19_log="$(cat "${S19_STATE}/compose-calls.log")"
s19_dry_sha_after="$(sha256sum "${S19_DRY_DIR}/.env" | awk '{print $1}')"
assert_eq "$rc" "0" "19e: dry run succeeds with hand-started voice-bot"
assert_contains "$out" "put COMPOSE_PROFILES=extra,voice-bot in .env" "19e: dry run notes combined COMPOSE_PROFILES line"
assert_not_contains "$s19_log" " pull" "19e: dry run does not pull"
assert_not_contains "$s19_log" " stop" "19e: dry run does not stop"
assert_not_contains "$s19_log" " up " "19e: dry run does not run up"
assert_eq "$s19_dry_sha_after" "$s19_dry_sha_before" "19e: dry run leaves .env byte-identical"

# 19f. smoke-check.sh warns (never fails) when an existing voice-bot is stopped or not on ARC_VERSION,
#      and stays quiet when absent, matching ARC_VERSION, or overridden via PLAYER_ONE_VOICE_BOT_IMAGE.
S19_SMK_DIR="${WORK_ROOT}/s19-smoke"
S19_SMK_BIN="${WORK_ROOT}/s19-smoke-bin"
mkdir -p "$S19_SMK_DIR" "$S19_SMK_BIN"
cp "${DEPLOY_DIR}/smoke-check.sh" "${DEPLOY_DIR}/docker-compose.yml" "$S19_SMK_DIR/"
chmod +x "${S19_SMK_DIR}/smoke-check.sh"
cat > "${S19_SMK_DIR}/.env" <<'EOF'
ARC_VERSION=4.2.0
OLLAMA_URL=http://host.docker.internal:11434
EOF
cp "${SMK_BIN}/curl" "${S19_SMK_BIN}/curl"
cat > "${S19_SMK_BIN}/docker" <<EOF
#!/usr/bin/env bash
set -euo pipefail
args="\$*"
case "\$args" in
  *"--profile voice-bot ps -a -q voice-bot"*)
    if [[ "\${STUB_VB_EXISTS:-0}" == "1" ]]; then
      printf '%s\n' "vb-cid"
    fi
    exit 0
    ;;
  "inspect -f {{.State.Status}} {{.Config.Image}} vb-cid")
    printf '%s %s\n' "\${STUB_VB_STATUS:-running}" "\${STUB_VB_IMAGE:-ghcr.io/1p-dev/arc/voice-bot:4.2.0}"
    exit 0
    ;;
  *" ps --services --status running"*)
    "${SMK_BIN}/docker" "\$@"
    if [[ "\${STUB_VB_EXISTS:-0}" == "1" && "\${STUB_VB_STATUS:-running}" == "running" ]]; then
      printf '%s\n' "voice-bot"
    fi
    exit 0
    ;;
esac
exec "${SMK_BIN}/docker" "\$@"
EOF
chmod +x "${S19_SMK_BIN}/docker"

s19_smoke() {
  local dir="$1"
  shift
  env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE \
    -u PLAYER_ONE_VOICE_BOT_IMAGE -u SMOKE_USE_SUDO_DOCKER \
    PATH="${S19_SMK_BIN}:$PATH" SMOKE_TIMEOUT_S=1 STUB_FOLD_PROVIDERS="$PROVIDERS_OK" \
    "$@" "${dir}/smoke-check.sh" http://arc.test 2>&1
}

# 19f(i). Install without voice: no warning.
set +e
out="$(s19_smoke "$S19_SMK_DIR" env STUB_VB_EXISTS=0)"
rc=$?
set -e
assert_eq "$rc" "0" "19f(i): smoke-check passes without voice"
assert_not_contains "$out" "[WARN]" "19f(i): no warning for install without voice"

# 19f(ii). Running voice-bot on matching ARC_VERSION: no warning.
set +e
out="$(s19_smoke "$S19_SMK_DIR" env STUB_VB_EXISTS=1 STUB_VB_STATUS=running STUB_VB_IMAGE="ghcr.io/1p-dev/arc/voice-bot:4.2.0")"
rc=$?
set -e
assert_eq "$rc" "0" "19f(ii): smoke-check passes when voice-bot matches ARC_VERSION"
assert_contains "$out" "Voice bot reachable through proxy at /voice-bot/health (HTTP 200)" "19f(ii): checks running voice-bot health"
assert_not_contains "$out" "[WARN]" "19f(ii): no warning when voice-bot matches ARC_VERSION"

# 19f(iii). Running voice-bot on matching ARC_VERSION with digest: no warning.
set +e
out="$(s19_smoke "$S19_SMK_DIR" env STUB_VB_EXISTS=1 STUB_VB_STATUS=running STUB_VB_IMAGE="ghcr.io/1p-dev/arc/voice-bot:4.2.0@sha256:abcdef0123456789")"
rc=$?
set -e
assert_eq "$rc" "0" "19f(iii): smoke-check passes when voice-bot matches ARC_VERSION with digest"
assert_not_contains "$out" "[WARN]" "19f(iii): no warning when digest-pinned image matches ARC_VERSION"

# 19f(iv). Existing voice-bot stopped: warning (not failure) with both commands.
set +e
out="$(s19_smoke "$S19_SMK_DIR" env STUB_VB_EXISTS=1 STUB_VB_STATUS=exited STUB_VB_IMAGE="ghcr.io/1p-dev/arc/voice-bot:4.1.0")"
rc=$?
set -e
assert_eq "$rc" "0" "19f(iv): stopped voice-bot warns instead of failing"
assert_contains "$out" "[WARN] Voice bot container is exited." "19f(iv): warns that voice-bot container is exited"
assert_contains "$out" "docker compose --profile voice-bot pull voice-bot" "19f(iv): warning includes pull command"
assert_contains "$out" "docker compose --profile voice-bot up -d voice-bot" "19f(iv): warning includes up -d command"
assert_contains "$out" "0 failed, 1 warning(s)" "19f(iv): summary reports 0 failed and 1 warning"

# 19f(v). Running voice-bot on stale version: warning (not failure) with both commands.
set +e
out="$(s19_smoke "$S19_SMK_DIR" env STUB_VB_EXISTS=1 STUB_VB_STATUS=running STUB_VB_IMAGE="ghcr.io/1p-dev/arc/voice-bot:4.1.0")"
rc=$?
set -e
assert_eq "$rc" "0" "19f(v): stale voice-bot warns instead of failing"
assert_contains "$out" "[WARN] Voice bot runs ghcr.io/1p-dev/arc/voice-bot:4.1.0 instead of ARC_VERSION (4.2.0)." "19f(v): warns on voice-bot version mismatch"
assert_contains "$out" "docker compose --profile voice-bot pull voice-bot" "19f(v): warning includes pull command"
assert_contains "$out" "docker compose --profile voice-bot up -d voice-bot" "19f(v): warning includes up -d command"
assert_contains "$out" "0 failed, 1 warning(s)" "19f(v): summary reports 0 failed and 1 warning"

# 19f(vi). Custom PLAYER_ONE_VOICE_BOT_IMAGE in .env: no warning.
S19_SMK_CUSTOM_DIR="${WORK_ROOT}/s19-smoke-custom"
cp -a "$S19_SMK_DIR" "$S19_SMK_CUSTOM_DIR"
printf 'PLAYER_ONE_VOICE_BOT_IMAGE=registry.example.com/custom/voice-bot:dev\n' >> "${S19_SMK_CUSTOM_DIR}/.env"
set +e
out="$(s19_smoke "$S19_SMK_CUSTOM_DIR" env STUB_VB_EXISTS=1 STUB_VB_STATUS=running STUB_VB_IMAGE="registry.example.com/custom/voice-bot:dev")"
rc=$?
set -e
assert_eq "$rc" "0" "19f(vi): smoke-check passes with custom PLAYER_ONE_VOICE_BOT_IMAGE in .env"
assert_not_contains "$out" "[WARN]" "19f(vi): no warning when PLAYER_ONE_VOICE_BOT_IMAGE is set in .env"

# 19f(vii). Custom PLAYER_ONE_VOICE_BOT_IMAGE in shell environment: no warning.
set +e
out="$(s19_smoke "$S19_SMK_DIR" env PLAYER_ONE_VOICE_BOT_IMAGE="registry.example.com/custom/voice-bot:dev" STUB_VB_EXISTS=1 STUB_VB_STATUS=running STUB_VB_IMAGE="registry.example.com/custom/voice-bot:dev")"
rc=$?
set -e
assert_eq "$rc" "0" "19f(vii): smoke-check passes with custom PLAYER_ONE_VOICE_BOT_IMAGE in shell"
assert_not_contains "$out" "[WARN]" "19f(vii): no warning when PLAYER_ONE_VOICE_BOT_IMAGE is set in shell"

# 19g. README and .env.example instruct putting COMPOSE_PROFILES=voice-bot in .env.
assert_contains "$(cat "${DEPLOY_DIR}/README.md")" "COMPOSE_PROFILES=voice-bot" "19g: deploy/README.md documents COMPOSE_PROFILES=voice-bot"
assert_contains "$(cat "${DEPLOY_DIR}/.env.example")" "Set COMPOSE_PROFILES=voice-bot" "19g: deploy/.env.example instructs setting COMPOSE_PROFILES=voice-bot"

# 19h(i). Hand-started voice-bot with custom PLAYER_ONE_VOICE_BOT_IMAGE in .env:
#         omit added profile from pull only (extra stays in pull via --env-file),
#         keep combined profiles on stop and start, and do not advise editing .env.
S19_IMG_ENV_DIR="${WORK_ROOT}/s19-img-env"
s19_make_install "$S19_IMG_ENV_DIR" "COMPOSE_PROFILES=extra"
printf 'PLAYER_ONE_VOICE_BOT_IMAGE=local/voice-bot:custom\n' >> "${S19_IMG_ENV_DIR}/.env"
: > "${S19_STATE}/compose-calls.log"
: > "${S19_STATE}/docker.log"
rm -f "${S19_STATE}/last-pull.env"
set +e
out="$(env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE -u PLAYER_ONE_VOICE_BOT_IMAGE \
  PATH="${S19_BIN}:$PATH" STUB_DOCKER_STATE="$S19_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_VOICE_RUNNING=1 STUB_PS_IDS="arc-gateway-1 arc-voice-bot-1" \
  "${S19_IMG_ENV_DIR}/upgrade.sh" v4.2.0 --backup --backup-dir "${WORK_ROOT}/s19-bkp-img-env" --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
s19_log="$(cat "${S19_STATE}/compose-calls.log")"
s19_pull_line="$(grep ' pull$' <<< "$s19_log" | head -n 1 || true)"
s19_stop_line="$(grep ' voice-bot stop$' <<< "$s19_log" | head -n 1 || true)"
s19_up_line="$(grep ' up -d$' <<< "$s19_log" | head -n 1 || true)"
assert_eq "$rc" "0" "19h(i): upgrade succeeds with custom PLAYER_ONE_VOICE_BOT_IMAGE in .env"
assert_contains "$s19_pull_line" "COMPOSE_PROFILES=<unset> | compose " "19h(i): pull omits added voice-bot profile"
assert_not_contains "$s19_pull_line" "--profile" "19h(i): pull passes no --profile flags"
assert_eq "$(grep '^COMPOSE_PROFILES=' "${S19_STATE}/last-pull.env" || true)" "COMPOSE_PROFILES=extra" "19h(i): pull env-file still carries extra without voice-bot"
assert_contains "$s19_stop_line" "COMPOSE_PROFILES=extra,voice-bot | compose " "19h(i): stop keeps extra and voice-bot"
assert_eq "$s19_up_line" "COMPOSE_PROFILES=extra,voice-bot | compose up -d" "19h(i): up -d starts extra and voice-bot"
assert_contains "$out" "Note: voice-bot is running with its own image; including it for this run only and keeping that image." "19h(i): note says voice-bot is included and keeps its own image"
assert_not_contains "$out" "put COMPOSE_PROFILES=" "19h(i): note does not advise putting COMPOSE_PROFILES into .env"
assert_eq "$(grep '^COMPOSE_PROFILES=' "${S19_IMG_ENV_DIR}/.env" || true)" "COMPOSE_PROFILES=extra" "19h(i): .env keeps COMPOSE_PROFILES=extra unchanged"
assert_eq "$(grep '^PLAYER_ONE_VOICE_BOT_IMAGE=' "${S19_IMG_ENV_DIR}/.env" || true)" "PLAYER_ONE_VOICE_BOT_IMAGE=local/voice-bot:custom" "19h(i): .env preserves custom PLAYER_ONE_VOICE_BOT_IMAGE"

# 19h(ii). Hand-started voice-bot with custom PLAYER_ONE_VOICE_BOT_IMAGE in the shell:
#          same pull-skip, stop/start inclusion, extra kept in pull, and note without .env advice.
S19_IMG_SH_DIR="${WORK_ROOT}/s19-img-shell"
s19_make_install "$S19_IMG_SH_DIR" "COMPOSE_PROFILES=extra"
: > "${S19_STATE}/compose-calls.log"
: > "${S19_STATE}/docker.log"
rm -f "${S19_STATE}/last-pull.env"
set +e
out="$(env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE \
  PLAYER_ONE_VOICE_BOT_IMAGE="local/voice-bot:shell" \
  PATH="${S19_BIN}:$PATH" STUB_DOCKER_STATE="$S19_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_VOICE_RUNNING=1 STUB_PS_IDS="arc-gateway-1 arc-voice-bot-1" \
  "${S19_IMG_SH_DIR}/upgrade.sh" v4.2.0 --backup --backup-dir "${WORK_ROOT}/s19-bkp-img-sh" --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
s19_log="$(cat "${S19_STATE}/compose-calls.log")"
s19_pull_line="$(grep ' pull$' <<< "$s19_log" | head -n 1 || true)"
s19_stop_line="$(grep ' voice-bot stop$' <<< "$s19_log" | head -n 1 || true)"
s19_up_line="$(grep ' up -d$' <<< "$s19_log" | head -n 1 || true)"
assert_eq "$rc" "0" "19h(ii): upgrade succeeds with custom PLAYER_ONE_VOICE_BOT_IMAGE in shell"
assert_contains "$s19_pull_line" "COMPOSE_PROFILES=<unset> | compose " "19h(ii): pull omits added voice-bot profile"
assert_not_contains "$s19_pull_line" "--profile" "19h(ii): pull passes no --profile flags"
assert_eq "$(grep '^COMPOSE_PROFILES=' "${S19_STATE}/last-pull.env" || true)" "COMPOSE_PROFILES=extra" "19h(ii): pull env-file still carries extra without voice-bot"
assert_contains "$s19_stop_line" "COMPOSE_PROFILES=extra,voice-bot | compose " "19h(ii): stop keeps extra and voice-bot"
assert_eq "$s19_up_line" "COMPOSE_PROFILES=extra,voice-bot | compose up -d" "19h(ii): up -d starts extra and voice-bot"
assert_contains "$out" "Note: voice-bot is running with its own image; including it for this run only and keeping that image." "19h(ii): note says voice-bot is included and keeps its own image"
assert_not_contains "$out" "put COMPOSE_PROFILES=" "19h(ii): note does not advise putting COMPOSE_PROFILES into .env"
assert_eq "$(grep '^COMPOSE_PROFILES=' "${S19_IMG_SH_DIR}/.env" || true)" "COMPOSE_PROFILES=extra" "19h(ii): .env keeps COMPOSE_PROFILES=extra unchanged"
assert_not_contains "$(cat "${S19_IMG_SH_DIR}/.env")" "PLAYER_ONE_VOICE_BOT_IMAGE=" "19h(ii): .env does not write shell PLAYER_ONE_VOICE_BOT_IMAGE"

# 19h(iii). voice-bot already listed in .env with PLAYER_ONE_VOICE_BOT_IMAGE set: behavior unchanged.
S19_IMG_LISTED_DIR="${WORK_ROOT}/s19-img-listed"
s19_make_install "$S19_IMG_LISTED_DIR" "COMPOSE_PROFILES=extra,voice-bot"
printf 'PLAYER_ONE_VOICE_BOT_IMAGE=local/voice-bot:custom\n' >> "${S19_IMG_LISTED_DIR}/.env"
: > "${S19_STATE}/compose-calls.log"
: > "${S19_STATE}/docker.log"
rm -f "${S19_STATE}/last-pull.env"
set +e
out="$(env -u COMPOSE_PROFILES -u COMPOSE_PROJECT_NAME -u COMPOSE_FILE -u PLAYER_ONE_VOICE_BOT_IMAGE \
  PATH="${S19_BIN}:$PATH" STUB_DOCKER_STATE="$S19_STATE" ARC_UPGRADE_SKIP_NOTES_API=1 \
  STUB_VOICE_RUNNING=1 \
  "${S19_IMG_LISTED_DIR}/upgrade.sh" v4.2.0 --no-backup --skip-smoke --tarball-url "file://${TGZ_420}" 2>&1)"
rc=$?
set -e
s19_log="$(cat "${S19_STATE}/compose-calls.log")"
s19_pull_line="$(grep ' pull$' <<< "$s19_log" | head -n 1 || true)"
assert_eq "$rc" "0" "19h(iii): upgrade unchanged when voice-bot is already in .env with custom image"
assert_not_contains "$out" "Note: voice-bot is running" "19h(iii): prints no note when voice-bot is already in .env"
assert_contains "$s19_pull_line" "COMPOSE_PROFILES=<unset> | compose " "19h(iii): pull defers to .env when voice-bot is already listed"
assert_eq "$(grep '^COMPOSE_PROFILES=' "${S19_STATE}/last-pull.env" || true)" "COMPOSE_PROFILES=extra,voice-bot" "19h(iii): pull env-file keeps existing COMPOSE_PROFILES=extra,voice-bot"

echo
echo "Unit test summary: ${PASS} passed, ${FAIL} failed"
if (( FAIL > 0 )); then
  exit 1
fi
