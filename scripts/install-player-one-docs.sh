#!/usr/bin/env bash
# Install or upgrade the player-one-docs document toolchain on a bare-metal host.
#
# Containers get this from the Dockerfile's `document-runtime` stage. Bare-metal
# hosts had no equivalent, so six shipped skills instructed agents to run an
# `player-one-docs` CLI that was never installed on mai or host.example.com (issue #465). This
# script is that missing step, and it deliberately mirrors the Dockerfile stage
# so the two cannot drift: same layout under /opt/player-one-docs, same pinned
# versions from package-lock.json and requirements.txt, same two symlinks, same
# doctor-and-smoke verification before it reports success.

set -Eeuo pipefail

log() { printf '[player-one-docs-install] %s\n' "$*"; }
fail() { printf '[player-one-docs-install] ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Usage: sudo bash scripts/install-player-one-docs.sh [options]

Options:
  --source <dir>        services/player-one-docs to install from (default: alongside this script)
  --prefix <dir>        Install root (default: /opt/player-one-docs)
  --bin-dir <dir>       Where the two wrappers are linked (default: /usr/local/bin)
  --gateway-user <user> User whose PATH is checked at the end (default: SUDO_USER)
  --skip-render-deps    Do not apt-install the system render packages
  --skip-verify         Install without running doctor and the smoke test
  -h, --help            Show this help

Installs the system render packages, the node CLI with `npm ci --omit=dev`, and
an isolated Python venv from requirements.txt, then links `player-one-docs` and
`markitdown` onto PATH. The
venv is isolated on purpose: runtime customer packages must not be able to
shadow these pinned document dependencies.

Idempotent. Re-running upgrades in place and re-converges the venv, so it is
also the way to apply a change to requirements.txt or package-lock.json.
EOF
}

SOURCE_DIR=""
PREFIX="/opt/player-one-docs"
BIN_DIR="/usr/local/bin"
GATEWAY_USER="${SUDO_USER:-}"
SKIP_VERIFY=0
SKIP_RENDER_DEPS=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --source)
      [[ $# -ge 2 ]] || fail '--source requires a value'
      SOURCE_DIR="$2"; shift 2 ;;
    --prefix)
      [[ $# -ge 2 ]] || fail '--prefix requires a value'
      PREFIX="$2"; shift 2 ;;
    --bin-dir)
      [[ $# -ge 2 ]] || fail '--bin-dir requires a value'
      BIN_DIR="$2"; shift 2 ;;
    --gateway-user)
      [[ $# -ge 2 ]] || fail '--gateway-user requires a value'
      GATEWAY_USER="$2"; shift 2 ;;
    --skip-render-deps)
      SKIP_RENDER_DEPS=1; shift ;;
    --skip-verify)
      SKIP_VERIFY=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    *)
      fail "unknown argument: $1" ;;
  esac
done

[[ "$(id -u)" -eq 0 ]] || fail 'must run as root (writes to /opt and /usr/local/bin)'

if [[ -z "$SOURCE_DIR" ]]; then
  SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
  SOURCE_DIR="${SCRIPT_DIR}/../services/player-one-docs"
fi
[[ -d "$SOURCE_DIR" ]] || fail "source directory not found: $SOURCE_DIR"
SOURCE_DIR="$(cd -- "$SOURCE_DIR" && pwd)"
for required in package.json package-lock.json requirements.txt cli.mjs pdf_ops.py bin; do
  [[ -e "${SOURCE_DIR}/${required}" ]] || fail "source is missing ${required}: $SOURCE_DIR"
done

# The venv needs the stdlib venv module, which Debian splits into its own package.
command -v python3 >/dev/null 2>&1 || fail 'python3 not found'
command -v node >/dev/null 2>&1 || fail 'node not found'
command -v npm >/dev/null 2>&1 || fail 'npm not found'
# `import venv` succeeds on a Debian host that still cannot BUILD one: the
# ensurepip half lives in the versioned python3.X-venv package, and without it
# venv creation fails late, after npm has already run. Check what actually
# matters, and name the versioned package in the message.
if ! python3 -c 'import ensurepip' >/dev/null 2>&1; then
  PY_MM="$(python3 -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")' 2>/dev/null || echo 3)"
  fail "python venv support incomplete (ensurepip missing). Install it: apt install python${PY_MM}-venv"
fi

log "source ${SOURCE_DIR}"
log "prefix ${PREFIX}"

mkdir -p "$PREFIX"

# Copy sources first, excluding anything this script builds. node_modules and
# .venv must never come from the source tree: a developer checkout carries a
# host-specific node_modules, and copying it over would defeat `npm ci` and can
# drag in broken symlinks. The Dockerfile gets this for free from .dockerignore.
# The exact document-render set from the Dockerfile's document-runtime stage.
# Bare metal matches the image list for list: an ad-hoc subset is how the two
# drift, and `player-one-docs doctor` gates the image build on precisely these being
# present. Deliberately NOT included: python-is-python3, which is free in a
# container and repoints `python` system-wide on a live host, for every user and
# every unrelated service. The venv already makes player-one-docs immune to it.
RENDER_PACKAGES=(
  # PDF extraction, validation, transformation and OCR
  poppler-utils qpdf ocrmypdf tesseract-ocr tesseract-ocr-eng img2pdf
  # Office/PDF rendering and document conversion
  libreoffice-impress libreoffice-draw pandoc weasyprint imagemagick
  # Broad, metrically compatible font coverage for customer documents
  fontconfig fonts-dejavu-core fonts-liberation2
  fonts-crosextra-carlito fonts-crosextra-caladea
  fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji
)

install_render_packages() {
  if [[ "$SKIP_RENDER_DEPS" -eq 1 ]]; then
    log 'skipping system render packages by request'
    return 0
  fi
  if ! command -v apt-get >/dev/null 2>&1; then
    log 'WARNING: apt-get not found; install the render packages by hand'
    return 0
  fi
  # Only touch apt when something is actually absent, so a re-run is cheap and
  # does not upgrade unrelated packages on a live host.
  local missing=()
  local pkg
  for pkg in "${RENDER_PACKAGES[@]}"; do
    dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null | grep -q '^install ok installed$' || missing+=("$pkg")
  done
  if [[ ${#missing[@]} -eq 0 ]]; then
    log 'system render packages already present'
    return 0
  fi
  log "installing ${#missing[@]} system render packages: ${missing[*]}"
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "${missing[@]}"
}

install_render_packages

log 'syncing sources'
if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete \
    --exclude '.venv/' --exclude 'node_modules/' \
    "${SOURCE_DIR}/" "${PREFIX}/"
else
  # tar keeps this dependency-free on a minimal host.
  ( cd "$SOURCE_DIR" && tar -cf - --exclude='./.venv' --exclude='./node_modules' . ) \
    | ( cd "$PREFIX" && tar -xf - )
fi

# The tracked wrappers hardcode /opt/player-one-docs, because that is the designed
# layout and what the Dockerfile stage uses. Keep an /opt install byte-identical
# to the image, and rewrite the literal only for a non-default prefix, which is
# how this script stays testable without root.
if [[ "$PREFIX" != "/opt/player-one-docs" ]]; then
  log "rewriting wrapper prefix to ${PREFIX}"
  for wrapper in "${PREFIX}"/bin/*; do
    [[ -f "$wrapper" ]] || continue
    sed -i "s#/opt/player-one-docs#${PREFIX}#g" "$wrapper"
  done
fi

log 'installing node dependencies (npm ci --omit=dev)'
( cd "$PREFIX" && npm ci --omit=dev )

# A venv that failed partway through creation still leaves a working
# .venv/bin/python behind, with no pip. Testing for python alone therefore
# treats a broken venv as present forever, and the pip step then fails on every
# re-run. Require a pip that actually executes, and rebuild if it does not.
if [[ -x "${PREFIX}/.venv/bin/pip" ]] && "${PREFIX}/.venv/bin/pip" --version >/dev/null 2>&1; then
  log 'python venv present, re-converging'
else
  if [[ -e "${PREFIX}/.venv" ]]; then
    log 'python venv incomplete (no working pip), rebuilding'
    rm -rf "${PREFIX}/.venv"
  else
    log 'creating python venv'
  fi
  python3 -m venv "${PREFIX}/.venv" \
    || fail 'venv creation failed; on Debian install the versioned python3.X-venv package'
fi
log 'installing python requirements (pinned)'
"${PREFIX}/.venv/bin/pip" install --quiet --disable-pip-version-check --no-cache-dir \
  -r "${PREFIX}/requirements.txt"

chmod 755 "${PREFIX}/cli.mjs" "${PREFIX}/pdf_ops.py"
chmod 755 "${PREFIX}"/bin/* 2>/dev/null || true
if compgen -G "${PREFIX}/test/*" >/dev/null; then
  chmod 755 "${PREFIX}"/test/*.py "${PREFIX}"/test/*.mjs 2>/dev/null || true
fi
# World-readable: the runtime runs as a non-root user and must be able to read
# the venv and the CLI.
chmod -R a+rX "$PREFIX"

mkdir -p "$BIN_DIR"
ln -sf "${PREFIX}/bin/player-one-docs" "${BIN_DIR}/player-one-docs"
ln -sf "${PREFIX}/bin/markitdown" "${BIN_DIR}/markitdown"
log "linked player-one-docs and markitdown into ${BIN_DIR}"

if [[ "$SKIP_VERIFY" -eq 1 ]]; then
  log 'verification skipped by request'
  exit 0
fi

# `doctor` folds three different things into one boolean: the node packages and
# the python venv, which this script owns, and a list of system rendering
# binaries (LibreOffice, poppler, pandoc, weasyprint, ...) which come from apt
# and are the host's business. It exits 1 if ANY are missing, so treating its
# exit code as this install's verdict would fail on every host that simply does
# not render documents. Split the two: hard-fail on what we installed, warn
# about the rest.
log 'verifying: player-one-docs doctor'
DOCTOR_JSON="$("${BIN_DIR}/player-one-docs" doctor --json 2>/dev/null || true)"
[[ -n "$DOCTOR_JSON" ]] || fail 'player-one-docs doctor produced no output'

DOCTOR_VERDICT="$(printf '%s' "$DOCTOR_JSON" | node -e '
  let raw = "";
  process.stdin.on("data", (c) => { raw += c; });
  process.stdin.on("end", () => {
    let d;
    try { d = JSON.parse(raw); } catch { console.log("PARSE_FAIL"); return; }
    const ours = [];
    if ((d.missingNodePackages ?? []).length) ours.push("node: " + d.missingNodePackages.join(", "));
    if (d.python?.ok !== true) ours.push("python venv: " + (d.python?.error ?? "not usable"));
    const host = (d.missing ?? []).filter((b) => b !== "markitdown");
    console.log((ours.length ? "OURS " + ours.join("; ") : "OURS_OK") + "\n" + (host.length ? "HOST " + host.join(" ") : "HOST_OK"));
  });
')"
[[ "$DOCTOR_VERDICT" != *PARSE_FAIL* ]] || fail 'could not parse player-one-docs doctor output'

if [[ "$DOCTOR_VERDICT" == *"OURS "* ]]; then
  fail "this install is incomplete -- $(printf '%s' "$DOCTOR_VERDICT" | sed -n 's/^OURS //p')"
fi
log 'node packages and python venv verified'

log 'verifying: markitdown'
"${PREFIX}/.venv/bin/markitdown" --help >/dev/null 2>&1 || fail 'markitdown not runnable'

HOST_MISSING="$(printf '%s' "$DOCTOR_VERDICT" | sed -n 's/^HOST //p')"
if [[ -n "$HOST_MISSING" ]]; then
  log "WARNING: system render binaries absent: ${HOST_MISSING}"
  log 'WARNING: these come from the host, not this script. Document rendering'
  log 'WARNING: will be limited until they are installed, e.g.:'
  log "WARNING:   apt install libreoffice poppler-utils qpdf pandoc weasyprint imagemagick"
  log 'skipping smoke test: it exercises those binaries'
elif [[ -f "${PREFIX}/test/smoke.mjs" ]]; then
  log 'verifying: smoke test'
  node "${PREFIX}/test/smoke.mjs" >/dev/null || fail 'smoke test failed'
  log 'smoke test passed'
fi

# The install is only useful if the runtime user can actually reach the binaries.
if [[ -n "$GATEWAY_USER" ]] && id "$GATEWAY_USER" >/dev/null 2>&1; then
  if su -l "$GATEWAY_USER" -c 'command -v player-one-docs >/dev/null 2>&1'; then
    log "player-one-docs is on PATH for ${GATEWAY_USER}"
  else
    log "WARNING: player-one-docs is not on PATH for ${GATEWAY_USER}; add ${BIN_DIR} to their PATH"
  fi
fi

log 'done'
