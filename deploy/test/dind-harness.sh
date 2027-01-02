#!/usr/bin/env bash
# End-to-end Docker-in-Docker (DinD) harness for deploy/install.sh,
# deploy/upgrade.sh, and deploy/restore.sh across two pinned versions (4.1.0 -> 4.2.0 -> restore 4.1.0).
#
# Runs against a real Docker Engine 29 daemon (inside docker:29-dind on a build runner)
# with the real pinned Traefik v3.6.25 image talking to /var/run/docker.sock.
# Builds lightweight stand-in app images locally (no private registry required) so
# it tests real Docker 29 API negotiation, real Traefik routing, real Docker volumes,
# real container stop order, real tar/SHA-256 backup & restore, Traefik override
# preservation across upgrades, and real HTTP smoke checks.
#
# Usage:
#   # Direct (when already inside a DinD container or isolated Docker host):
#   ./deploy/test/dind-harness.sh --in-daemon
#
#   # Outer launcher (starts an isolated docker:29-dind container, runs inside,
#   # and cleans up with docker rm -fv + volume/disk check):
#   ./deploy/test/dind-harness.sh

set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_DIR="$(CDPATH='' cd -- "${SCRIPT_DIR}/.." && pwd)"

DIND_IMAGE="${DIND_IMAGE:-docker:29-dind}"
DIND_CONTAINER="arc-installer-dind-$$"
DIND_VOLUME="arc-installer-dind-var-$$"
BASE_ALPINE="${BASE_ALPINE:-alpine:3.21@sha256:bc21487101ae47172509130ee1092cc273a831968d64b617776d1f69c81e42ab}"
TRAEFIK_IMAGE_REAL="${TRAEFIK_IMAGE_REAL:-traefik:v3.6.25}"

run_outer_dind() {
  local repo_root
  repo_root="$(CDPATH='' cd -- "${DEPLOY_DIR}/.." && pwd)"

  cleanup_outer() {
    docker rm -fv "$DIND_CONTAINER" >/dev/null 2>&1 || true
    docker volume rm -f "$DIND_VOLUME" >/dev/null 2>&1 || true
    printf '\n=== Post-cleanup Docker volumes & disk ===\n'
    docker volume ls || true
    df -h / || true
  }
  trap cleanup_outer EXIT INT TERM

  echo "Starting isolated DinD container (${DIND_IMAGE}) as ${DIND_CONTAINER} (named volume ${DIND_VOLUME})..."
  docker volume create "$DIND_VOLUME" >/dev/null
  docker run -d --privileged \
    --name "$DIND_CONTAINER" \
    -v "${DIND_VOLUME}:/var/lib/docker" \
    -v "${repo_root}:/repo:ro" \
    -e DOCKER_TLS_CERTDIR="" \
    "$DIND_IMAGE" \
    --host=unix:///var/run/docker.sock >/dev/null

  echo "Waiting for inner dockerd..."
  local i
  for i in $(seq 1 60); do
    if docker exec "$DIND_CONTAINER" docker info >/dev/null 2>&1; then
      break
    fi
    if (( i == 60 )); then
      echo "FATAL: inner dockerd failed to start" >&2
      docker logs "$DIND_CONTAINER" >&2 || true
      exit 1
    fi
    sleep 1
  done

  echo "Installing bash, curl, openssl, tar, util-linux, python3, sudo inside DinD container..."
  docker exec "$DIND_CONTAINER" apk add --no-cache bash curl openssl tar coreutils util-linux python3 sudo >/dev/null

  echo "Running installer/upgrade/restore harness inside DinD..."
  docker exec "$DIND_CONTAINER" bash /repo/deploy/test/dind-harness.sh --in-daemon
}

# Stand-in container image builder: serves real HTTP on port 80/18789/3030 and
# writes versioned state into the mounted named volumes.
build_standin_image() {
  local tag="$1"
  local version="$2"
  local build_dir="$3"
  mkdir -p "$build_dir"
  cat > "${build_dir}/Dockerfile" <<EOF
FROM ${BASE_ALPINE}
RUN apk add --no-cache python3 curl
COPY server.py /server.py
RUN chmod 644 /server.py
ENV STANDIN_VERSION=${version}
CMD ["python3", "/server.py"]
EOF
  cat > "${build_dir}/server.py" <<'PY'
import http.server, json, os, signal, socketserver, sys, urllib.parse

PORT = int(os.environ.get("STANDIN_PORT", "8080"))
ROLE = os.environ.get("STANDIN_ROLE", "gateway")
VER = os.environ.get("STANDIN_VERSION", "0.0.0")

# Match the real Fold container: start as root to hand /data to uid:gid 1000:1000,
# then exec as 1000:1000 so PID 1 runs as uid 1000 and /proc/1/environ is owned by
# 1000:1000 (execv resets dumpable=1 on Linux, matching setpriv in docker-compose.yml).
if ROLE == "fold" and os.geteuid() == 0:
    os.makedirs("/data", exist_ok=True)
    os.chown("/data", 1000, 1000)
    for root, dirs, files in os.walk("/data"):
        for name in dirs + files:
            os.lchown(os.path.join(root, name), 1000, 1000)
    os.environ["HOME"] = "/data"
    os.setgroups([])
    os.setgid(1000)
    os.setuid(1000)
    os.execv(sys.executable, [sys.executable, "/server.py"])

# Seed persistent state files into mounted volumes on boot if missing.
if ROLE == "gateway":
    os.makedirs("/home/node/.1p/vault-keys", exist_ok=True)
    os.makedirs("/data/state", exist_ok=True)
    kr = "/home/node/.1p/vault-keys/keyring.json"
    if not os.path.exists(kr):
        with open(kr, "w") as fh:
            fh.write(json.dumps({"keyring_origin_version": VER}) + "\n")
    db = "/data/state/vault.db"
    if not os.path.exists(db):
        with open(db, "w") as fh:
            fh.write(f"vault-db-origin:{VER}\n")
    with open("/data/state/migration.marker", "w") as fh:
        fh.write(f"migrated-to:{VER}\n")
elif ROLE == "fold":
    os.makedirs("/data", exist_ok=True)
    for suffix in ("", "-wal", "-shm"):
        p = f"/data/fold.db{suffix}"
        if not os.path.exists(p):
            with open(p, "w") as fh:
                fh.write(f"fold-origin:{VER}{suffix}\n")
    with open("/data/fold.version", "w") as fh:
        fh.write(f"{VER}\n")
elif ROLE == "qdrant":
    os.makedirs("/qdrant/storage", exist_ok=True)
    p = "/qdrant/storage/collection.meta"
    if not os.path.exists(p):
        with open(p, "w") as fh:
            fh.write(f"qdrant-origin:{VER}\n")
    with open("/qdrant/storage/qdrant.version", "w") as fh:
        fh.write(f"{VER}\n")

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        req_path = parsed.path
        if ROLE == "ui":
            # Mirror nginx UI container: never answer /health as healthy JSON,
            # so smoke-check.sh only passes once Traefik routes /health to gateway.
            if req_path == "/health":
                self.send_response(404)
                self.send_header("Content-Type", "text/plain")
                self.end_headers()
                self.wfile.write(b"not gateway")
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Security-Policy", "default-src 'self'")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.end_headers()
            self.wfile.write(f'<!doctype html><div id="root" data-ver="{VER}">Arc {VER}</div>'.encode())
            return
        if req_path == "/health":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"ok": True, "role": ROLE, "version": VER}).encode())
        elif ROLE == "fold" and req_path == "/health/ready":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(
                json.dumps(
                    {
                        "ready": True,
                        "checks": [
                            {"name": "database", "status": "healthy", "latency_ms": 1, "message": None},
                            {"name": "qdrant", "status": "healthy", "latency_ms": 2, "message": None},
                            {"name": "embeddings", "status": "healthy", "latency_ms": 1, "message": None},
                        ],
                    },
                    separators=(",", ":"),
                ).encode()
            )
        elif ROLE == "fold" and req_path == "/providers/embedding":
            has_provider = any(
                os.environ.get(k, "").strip()
                for k in ("GOOGLE_API_KEY", "OPENROUTER_API_KEY", "OLLAMA_URL")
            )
            providers = (
                [{"id": "standin", "name": "ollama", "enabled": True, "last_error": None}]
                if has_provider
                else []
            )
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(providers, separators=(",", ":")).encode())
        elif req_path in ("/api/auth/status", "/mcp", "/__jobs__/workspace-file") or req_path.startswith("/__files__/"):
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"ok": True, "role": ROLE, "route": req_path, "query": parsed.query, "version": VER}).encode())
        else:
            self.send_response(404)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"ok": False, "role": ROLE, "route": req_path}).encode())

    def log_message(self, fmt, *args):
        pass

class ReusableTCPServer(socketserver.TCPServer):
    allow_reuse_address = True

httpd = ReusableTCPServer(("0.0.0.0", PORT), Handler)

def handle_sigterm(_sig, _frame):
    # Exit cleanly with code 0 on SIGTERM so docker compose stop is clean (never 137).
    sys.exit(0)

signal.signal(signal.SIGTERM, handle_sigterm)
signal.signal(signal.SIGINT, handle_sigterm)
httpd.serve_forever()
PY
  docker build -q -t "$tag" "$build_dir" >/dev/null
}

make_dind_compose() {
  local dst="$1"
  cat > "$dst" <<'EOF'
name: arc

services:
  traefik:
    image: ${TRAEFIK_IMAGE:-traefik:v3.6.25}
    restart: unless-stopped
    command:
      - "--providers.docker=true"
      - "--providers.docker.exposedbydefault=false"
      - "--entrypoints.web.address=:80"
      - "--entrypoints.web.http.encodedCharacters.allowEncodedSlash=true"
      - "--entrypoints.web.http.encodedCharacters.allowEncodedBackSlash=true"
      - "--entrypoints.web.http.encodedCharacters.allowEncodedNullCharacter=true"
      - "--entrypoints.web.http.encodedCharacters.allowEncodedSemicolon=true"
      - "--entrypoints.web.http.encodedCharacters.allowEncodedPercent=true"
      - "--entrypoints.web.http.encodedCharacters.allowEncodedQuestionMark=true"
      - "--entrypoints.web.http.encodedCharacters.allowEncodedHash=true"
      - "--global.checkNewVersion=false"
      - "--global.sendAnonymousUsage=false"
    ports:
      - "${HTTP_PORT:-8080}:80"
    networks:
      - arc
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock:ro

  ui:
    image: ${PLAYER_ONE_UI_IMAGE:-ghcr.io/1p-dev/arc/ui:${ARC_VERSION:?set ARC_VERSION in .env (the installer does this)}}
    restart: unless-stopped
    environment:
      STANDIN_PORT: "80"
      STANDIN_ROLE: "ui"
    networks:
      - arc
    labels:
      - "traefik.enable=true"
      - "traefik.http.routers.ui.rule=PathPrefix(`/`)"
      - "traefik.http.routers.ui.entrypoints=web"
      - "traefik.http.routers.ui.service=ui"
      - "traefik.http.routers.ui.priority=1"
      - "traefik.http.services.ui.loadbalancer.server.port=80"

  gateway:
    image: ${PLAYER_ONE_GATEWAY_IMAGE:-ghcr.io/1p-dev/arc/gateway:${ARC_VERSION:?set ARC_VERSION in .env (the installer does this)}}
    restart: unless-stopped
    environment:
      STANDIN_PORT: "18789"
      STANDIN_ROLE: "gateway"
      PLAYER_ONE_SEED_PASSWORD: "${PLAYER_ONE_SEED_PASSWORD:?missing password}" # secret-scan-ok: env interpolation only
    volumes:
      - player-one-home:/home/node/.1p
      - player-one-state:/data/state
      - player-one-tools:/data/tools
    networks:
      - arc
    labels:
      - "traefik.enable=true"
      - "traefik.http.routers.api.rule=PathPrefix(`/api`)"
      - "traefik.http.routers.api.entrypoints=web"
      - "traefik.http.routers.api.service=gateway"
      - "traefik.http.routers.api.priority=10"
      - "traefik.http.routers.health.rule=Path(`/health`)"
      - "traefik.http.routers.health.entrypoints=web"
      - "traefik.http.routers.health.service=gateway"
      - "traefik.http.routers.health.priority=10"
      - "traefik.http.routers.jobs.rule=PathPrefix(`/__jobs__`)"
      - "traefik.http.routers.jobs.entrypoints=web"
      - "traefik.http.routers.jobs.service=gateway"
      - "traefik.http.routers.jobs.priority=10"
      - "traefik.http.routers.files.rule=PathPrefix(`/__files__`)"
      - "traefik.http.routers.files.entrypoints=web"
      - "traefik.http.routers.files.service=gateway"
      - "traefik.http.routers.files.priority=10"
      - "traefik.http.routers.mcp.rule=Path(`/mcp`)"
      - "traefik.http.routers.mcp.entrypoints=web"
      - "traefik.http.routers.mcp.service=gateway"
      - "traefik.http.routers.mcp.priority=10"
      - "traefik.http.services.gateway.loadbalancer.server.port=18789"

  search-indexer:
    image: ${PLAYER_ONE_SEARCH_INDEXER_IMAGE:-ghcr.io/1p-dev/arc/search-indexer:${ARC_VERSION:?set ARC_VERSION in .env (the installer does this)}}
    restart: unless-stopped
    environment:
      STANDIN_PORT: "4318"
      STANDIN_ROLE: "search-indexer"
    volumes:
      - player-one-home:/home/node/.1p:ro
      - player-one-state:/data/state:ro
      - search-indexer-data:/data
    networks:
      - arc

  fold:
    image: ${FOLD_IMAGE:-ghcr.io/1p-dev/fold-community:${FOLD_VERSION:-0.6.4}}
    restart: unless-stopped
    environment:
      STANDIN_PORT: "3030"
      STANDIN_ROLE: "fold"
      ADMIN_API_KEY: ${FOLD_TOKEN:-} # secret-scan-ok: env interpolation only
      ADMIN_BOOTSTRAP_TOKEN: ${FOLD_TOKEN:-} # secret-scan-ok: env interpolation only
      LLM_PROVIDER_ARC_API_KEY: ${PLAYER_ONE_GATEWAY_TOKEN:-} # secret-scan-ok: env interpolation only
      GOOGLE_API_KEY: ${GOOGLE_API_KEY:-} # secret-scan-ok: env interpolation only
      OPENROUTER_API_KEY: ${OPENROUTER_API_KEY:-} # secret-scan-ok: env interpolation only
      OLLAMA_URL: ${OLLAMA_URL:-}
    volumes:
      - fold-data:/data
      - player-one-home:/player-one:ro
    networks:
      - arc

  qdrant:
    image: ${QDRANT_IMAGE:-qdrant/qdrant:v1.13.6}
    restart: unless-stopped
    environment:
      STANDIN_PORT: "6333"
      STANDIN_ROLE: "qdrant"
    volumes:
      - qdrant-data:/qdrant/storage
    networks:
      - arc

volumes:
  player-one-home:
  player-one-state:
  player-one-tools:
  search-indexer-data:
  fold-data:
  qdrant-data:

networks:
  arc:
EOF
}

make_dind_tarball() {
  local ver="$1"
  local fold_ver="$2"
  local out_tgz="$3"
  local stage="$4"
  local traefik_pin="${5:-${TRAEFIK_IMAGE_REAL}}"
  mkdir -p "${stage}/arc-${ver}/deploy"
  cp "${DEPLOY_DIR}/install.sh" "${DEPLOY_DIR}/upgrade.sh" "${DEPLOY_DIR}/restore.sh" "${DEPLOY_DIR}/smoke-check.sh" \
    "${DEPLOY_DIR}/install.ps1" "${DEPLOY_DIR}/upgrade.cmd" "${DEPLOY_DIR}/restore.cmd" "${DEPLOY_DIR}/smoke-check.cmd" \
    "${stage}/arc-${ver}/deploy/"
  make_dind_compose "${stage}/arc-${ver}/deploy/docker-compose.yml"
  cat > "${stage}/arc-${ver}/deploy/versions.env" <<EOF
ARC_VERSION=${ver}
FOLD_VERSION=${fold_ver}
QDRANT_IMAGE=qdrant/qdrant:v1.13.6
TRAEFIK_IMAGE=${traefik_pin}
BACKUP_HELPER_IMAGE=${BASE_ALPINE}
EOF
  tar -czf "$out_tgz" -C "$stage" "arc-${ver}"
}

INNER_WORK=""
INNER_INSTALL_DIR=""
INNER_NONROOT_INSTALL_DIR=""
INNER_HELPER_INSTALL_DIR=""
INNER_MOCK_PID=""

cleanup_inner() {
  if [[ -n "${INNER_MOCK_PID:-}" ]]; then
    kill "$INNER_MOCK_PID" >/dev/null 2>&1 || true
  fi
  if [[ -n "${INNER_HELPER_INSTALL_DIR:-}" && -f "${INNER_HELPER_INSTALL_DIR}/docker-compose.yml" ]]; then
    (
      cd "$INNER_HELPER_INSTALL_DIR" || exit 0
      docker compose --profile fold --profile voice-bot down -v >/dev/null 2>&1 || true
    )
  fi
  if [[ -n "${INNER_NONROOT_INSTALL_DIR:-}" && -f "${INNER_NONROOT_INSTALL_DIR}/docker-compose.yml" ]]; then
    (
      cd "$INNER_NONROOT_INSTALL_DIR" || exit 0
      docker compose --profile fold --profile voice-bot down -v >/dev/null 2>&1 || true
    )
  fi
  if [[ -n "${INNER_INSTALL_DIR:-}" && -f "${INNER_INSTALL_DIR}/docker-compose.yml" ]]; then
    (
      cd "$INNER_INSTALL_DIR" || exit 0
      docker compose --profile fold --profile voice-bot down -v >/dev/null 2>&1 || true
    )
  fi
  rm -f /etc/sudoers.d/arcuser >/dev/null 2>&1 || true
  if [[ -n "${INNER_WORK:-}" && -d "$INNER_WORK" ]]; then
    rm -rf "$INNER_WORK"
  fi
}

run_in_daemon() {
  local work
  work="$(mktemp -d)"
  chmod 755 "$work"
  local install_dir="${work}/arc-install"
  INNER_WORK="$work"
  INNER_INSTALL_DIR="$install_dir"
  trap cleanup_inner EXIT INT TERM

  echo "=== [DinD 1/8] Verify Docker 29 daemon, compose unpinned ARC_VERSION refusal, pull ${BASE_ALPINE} + ${TRAEFIK_IMAGE_REAL}, and build stand-ins ==="
  local srv_ver srv_min_api
  srv_ver="$(docker version --format '{{.Server.Version}}')"
  srv_min_api="$(docker version --format '{{.Server.MinAPIVersion}}')"
  echo "Inner Docker Engine: ${srv_ver} (min API ${srv_min_api})"
  if [[ "$srv_ver" != 29.* ]]; then
    echo "FATAL: expected Docker Engine 29.x inside DinD, got ${srv_ver}" >&2
    exit 1
  fi

  # Verify the real shipped deploy/docker-compose.yml refuses to run when ARC_VERSION is unset.
  set +e
  local unpinned_out unpinned_rc
  unpinned_out="$(docker compose -f "${DEPLOY_DIR}/docker-compose.yml" --env-file /dev/null config 2>&1)"
  unpinned_rc=$?
  set -e
  if (( unpinned_rc == 0 )) || ! grep -Fq "set ARC_VERSION in .env" <<< "$unpinned_out"; then
    echo "FATAL: deploy/docker-compose.yml did not refuse unset ARC_VERSION (rc=${unpinned_rc}): ${unpinned_out}" >&2
    exit 1
  fi
  echo "Verified deploy/docker-compose.yml refuses unset ARC_VERSION cleanly."

  docker pull -q "$BASE_ALPINE" >/dev/null
  docker pull -q "$TRAEFIK_IMAGE_REAL" >/dev/null
  build_standin_image "arc-standin:4.1.0" "4.1.0" "${work}/img-410"
  build_standin_image "arc-standin:4.2.0" "4.2.0" "${work}/img-420"
  build_standin_image "fold-standin:0.6.4" "0.6.4" "${work}/img-fold-64"
  build_standin_image "fold-standin:0.6.5" "0.6.5" "${work}/img-fold-65"

  # Tag images to match the compose references (local tags; compose pull uses local shim,
  # while traefik runs the real pulled traefik:v3.6.25 image talking to Docker 29's socket).
  for svc in gateway ui search-indexer; do
    docker tag "arc-standin:4.1.0" "ghcr.io/1p-dev/arc/${svc}:4.1.0"
    docker tag "arc-standin:4.2.0" "ghcr.io/1p-dev/arc/${svc}:4.2.0"
  done
  docker tag "fold-standin:0.6.4" "ghcr.io/1p-dev/fold-community:0.6.4"
  docker tag "fold-standin:0.6.5" "ghcr.io/1p-dev/fold-community:0.6.5"
  docker tag "arc-standin:4.1.0" "qdrant/qdrant:v1.13.6"
  # Tag a user-override alias of real traefik:v3.6.25 for the upgrade-override check in step 5.
  local user_traefik_override="traefik:v3.6-user-override"
  docker tag "$TRAEFIK_IMAGE_REAL" "$user_traefik_override"

  # Wrap docker so `docker compose ... pull` succeeds against our local test images
  # while every other docker/compose command hits the real DinD daemon!
  local wrap_bin="${work}/wrap-bin"
  mkdir -p "$wrap_bin"
  chmod 755 "$wrap_bin"
  local real_docker
  real_docker="$(command -v docker)"
  cat > "${wrap_bin}/docker" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" == "compose" ]]; then
  for a in "\$@"; do
    if [[ "\$a" == "pull" ]]; then
      exit 0
    fi
  done
fi
exec "${real_docker}" "\$@"
EOF
  chmod 755 "${wrap_bin}/docker"

  make_dind_tarball "4.1.0" "0.6.4" "${work}/v4.1.0.tar.gz" "${work}/stage-410" "$TRAEFIK_IMAGE_REAL"
  # v4.2.0 advertises a different Traefik pin not present locally so step 5 proves the user override survives.
  make_dind_tarball "4.2.0" "0.6.5" "${work}/v4.2.0.tar.gz" "${work}/stage-420" "traefik:v3.6.99-target-default"

  # Serve mock GitHub Releases API + release archive URLs locally inside DinD (for --api-base-url / --release-base-url).
  local mock_www="${work}/mock-www"
  mkdir -p "${mock_www}/repos/1p-dev/arc/releases" "${mock_www}/1p-dev/arc/archive/refs/tags"
  printf '{"tag_name": "v4.1.0"}\n' > "${mock_www}/repos/1p-dev/arc/releases/latest"
  cp "${work}/v4.1.0.tar.gz" "${mock_www}/1p-dev/arc/archive/refs/tags/v4.1.0.tar.gz"
  cp "${work}/v4.2.0.tar.gz" "${mock_www}/1p-dev/arc/archive/refs/tags/v4.2.0.tar.gz"
  local mock_port_file="${work}/mock.port"
  python3 - "$mock_www" "$mock_port_file" <<'PY' &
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
  INNER_MOCK_PID=$!
  for _ in $(seq 1 30); do
    [[ -s "$mock_port_file" ]] && break
    sleep 0.1
  done
  local mock_port mock_base
  mock_port="$(cat "$mock_port_file")"
  mock_base="http://127.0.0.1:${mock_port}"

  echo "=== [DinD 2/8] Piped install checks: no-TTY refusal and real TTY (script) prompt flow ==="
  # 2a. Piped with no controlling TTY must exit 2 and point to --non-interactive.
  set +e
  local no_tty_out no_tty_rc
  no_tty_out="$(setsid -w env PATH="${wrap_bin}:$PATH" \
    ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    bash -s -- --dir "${work}/arc-notty" --api-base-url "$mock_base" --release-base-url "$mock_base" --skip-smoke < "${DEPLOY_DIR}/install.sh" 2>&1)"
  no_tty_rc=$?
  set -e
  [[ "$no_tty_rc" == "2" ]] || { echo "FATAL: piped no-TTY expected rc 2, got $no_tty_rc ($no_tty_out)" >&2; exit 1; }
  grep -Fq -- "--non-interactive" <<< "$no_tty_out" || { echo "FATAL: piped no-TTY missing --non-interactive hint" >&2; exit 1; }

  # 2b. Piped WITH a real TTY via `script` reads prompts from /dev/tty and resolves latest v4.1.0 from mock API.
  local tty_dir="${work}/arc-piped-tty"
  local tty_cmd="cat '${DEPLOY_DIR}/install.sh' | env PATH='${wrap_bin}:$PATH' ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 bash -s -- --api-base-url '${mock_base}' --release-base-url '${mock_base}' --skip-smoke"
  {
    sleep 0.4; printf '%s\n' "$tty_dir"
    sleep 0.8; printf 'ttyadmin\n'
    sleep 0.3; printf 'tty-dind-pass\n'
    sleep 0.3; printf 'tty-dind-pass\n'
    sleep 0.3; printf 'http://127.0.0.1:18081\n'
    sleep 0.3; printf '3\n'
    sleep 0.3; printf 'http://host.docker.internal:11434\n'
    sleep 0.3; printf 'n\n'
  } | script -qec "$tty_cmd" /dev/null
  grep -Fq "ARC_VERSION=4.1.0" "${tty_dir}/.env" || { echo "FATAL: piped TTY install did not pin ARC_VERSION=4.1.0" >&2; exit 1; }
  grep -Fq "OLLAMA_URL=http://host.docker.internal:11434" "${tty_dir}/.env" || { echo "FATAL: piped TTY install did not write OLLAMA_URL" >&2; exit 1; }
  (
    cd "$tty_dir" || exit 0
    docker compose down -v >/dev/null 2>&1 || true
  )

  echo "=== [DinD 3/8] Fresh piped install via latest API (Docker absent simulated -> installed, live start + smoke-check) ==="
  # First simulate Docker absent by hiding docker behind a shim dir that installs wrap_bin/docker on sudo sh get-docker.sh
  local dabs_bin="${work}/dabs-bin"
  mkdir -p "$dabs_bin"
  cat > "${dabs_bin}/curl" <<'EOF'
#!/usr/bin/env bash
for arg in "$@"; do
  if [[ "$arg" == "https://get.docker.com" ]]; then
    out_file=""
    prev=""
    for a in "$@"; do
      [[ "$prev" == "-o" ]] && out_file="$a"
      prev="$a"
    done
    printf '#!/bin/sh\necho "simulated get.docker.com"\n' > "$out_file"
    exit 0
  fi
done
exec /usr/bin/curl "$@"
EOF
  chmod +x "${dabs_bin}/curl"

  cat > "${dabs_bin}/sudo" <<EOF
#!/usr/bin/env bash
while [[ "\${1:-}" == -* ]]; do
  shift
done
if [[ "\${1:-}" == "sh" && "\${2:-}" == *get-docker.sh ]]; then
  cp "${wrap_bin}/docker" "${dabs_bin}/docker"
  chmod +x "${dabs_bin}/docker"
  exit 0
fi
if [[ "\${1:-}" == "docker" ]]; then
  shift
  exec "${dabs_bin}/docker" "\$@"
fi
exit 0
EOF
  chmod +x "${dabs_bin}/sudo"

  # Build PATH excluding the directory holding real docker so install.sh triggers Docker setup.
  local filtered_path
  # Symlink needed utilities into dabs_bin so we do not need real docker's dir in PATH.
  local util
  for util in bash sh tar gzip gunzip openssl awk sed grep tr head tail cut wc cat cp mv rm mkdir chmod stat df uname id mktemp env find date dirname basename sha256sum python3 sleep sort install ls ln touch readlink; do
    if command -v "$util" >/dev/null 2>&1; then
      ln -sf "$(command -v "$util")" "${dabs_bin}/${util}"
    fi
  done
  filtered_path="${dabs_bin}"

  # shellcheck disable=SC2016
  printf "p'w\$x #1\n" > "${work}/pw.txt"
  PATH="$filtered_path" ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    bash -s -- \
      --non-interactive --install-docker \
      --dir "$install_dir" \
      --api-base-url "$mock_base" \
      --release-base-url "$mock_base" \
      --username "admin" \
      --password-file "${work}/pw.txt" \
      --url "http://127.0.0.1:18080" \
      --port 18080 \
      --fold-ollama-url "http://host.docker.internal:11434" \
      --with-fold --no-voice < "${DEPLOY_DIR}/install.sh"

  # Verify the stand-in Fold container's PID 1 runs as uid:gid 1000:1000 like a real install.
  local fold_proc_owner
  fold_proc_owner="$(docker exec arc-fold-1 python3 -c 'import os; s = os.stat("/proc/1/environ"); print(f"{s.st_uid}:{s.st_gid}")')"
  [[ "$fold_proc_owner" == "1000:1000" ]] || { echo "FATAL: expected stand-in Fold /proc/1/environ owner 1000:1000, got ${fold_proc_owner}" >&2; exit 1; }

  # Verify Compose parsed .env double-quoted password containing single quote, '$', and space literally.
  local parsed_pw
  parsed_pw="$(docker exec arc-gateway-1 printenv PLAYER_ONE_SEED_PASSWORD)"
  [[ "$parsed_pw" == "p'w\$x #1" ]] || { echo "FATAL: Compose misparsed password (got: $parsed_pw)" >&2; exit 1; }

  # Verify real Traefik v3.6.25 routed /health, /__jobs__/workspace-file (with %2F in query),
  # and /__files__/ (including percent-encoded filename segments %25 and %23) to gateway
  # over Docker 29's socket API >= 1.40.
  local health_json qs_json files_json encoded_files_json
  health_json="$(curl -fsS 'http://127.0.0.1:18080/health')"
  grep -Fq '"role": "gateway"' <<< "$health_json" || { echo "FATAL: /health did not reach gateway through Traefik (${health_json})" >&2; exit 1; }
  qs_json="$(curl -fsS 'http://127.0.0.1:18080/__jobs__/workspace-file?workspaceId=ws-1&path=dir%2Ffile.txt')"
  grep -Fq '"role": "gateway"' <<< "$qs_json" || { echo "FATAL: /__jobs__/workspace-file did not reach gateway (${qs_json})" >&2; exit 1; }
  grep -Fq 'path=dir%2Ffile.txt' <<< "$qs_json" || { echo "FATAL: Traefik altered %2F query string (${qs_json})" >&2; exit 1; }
  files_json="$(curl -fsS 'http://127.0.0.1:18080/__files__/abc/page.html')"
  grep -Fq '"role": "gateway"' <<< "$files_json" || { echo "FATAL: /__files__/ did not reach gateway (${files_json})" >&2; exit 1; }
  encoded_files_json="$(curl -fsS 'http://127.0.0.1:18080/__files__/tok/a%25b%23c.html')"
  grep -Fq '"role": "gateway"' <<< "$encoded_files_json" || { echo "FATAL: /__files__/tok/a%25b%23c.html did not reach gateway (${encoded_files_json})" >&2; exit 1; }
  grep -Fq '/__files__/tok/a%25b%23c.html' <<< "$encoded_files_json" || { echo "FATAL: Traefik altered encoded path segment (${encoded_files_json})" >&2; exit 1; }
  echo "Verified real ${TRAEFIK_IMAGE_REAL} on Docker ${srv_ver}: /health, /__jobs__/workspace-file?path=dir%2Ffile.txt, /__files__/abc/page.html, and /__files__/tok/a%25b%23c.html routed to gateway."

  echo "=== [DinD 4/8] Re-run piped install.sh with Docker present (idempotency check) ==="
  local env_hash_before env_hash_after
  env_hash_before="$(sha256sum "${install_dir}/.env" | awk '{print $1}')"
  printf '{"tag_name": "v4.2.0"}\n' > "${mock_www}/repos/1p-dev/arc/releases/latest"
  PATH="${wrap_bin}:$PATH" ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    bash -s -- \
      --non-interactive \
      --dir "$install_dir" \
      --api-base-url "$mock_base" \
      --release-base-url "$mock_base" \
      --password "SHOULD-NOT-WRITE" < "${DEPLOY_DIR}/install.sh"
  env_hash_after="$(sha256sum "${install_dir}/.env" | awk '{print $1}')"
  [[ "$env_hash_before" == "$env_hash_after" ]] || { echo "FATAL: .env changed on re-run" >&2; exit 1; }

  # Verify v4.1.0 state files exist in real Docker volumes
  local m_before
  m_before="$(docker run --rm -v arc_player-one-state:/s:ro "$BASE_ALPINE" cat /s/migration.marker)"
  [[ "$m_before" == "migrated-to:4.1.0" ]] || { echo "FATAL: expected migrated-to:4.1.0, got $m_before" >&2; exit 1; }

  echo "=== [DinD 4b/8] Second folder refused while first folder is running and then stopped (real Docker 29) ==="
  local gw_id_before second_run_dir="${work}/arc-second-running" second_stop_dir="${work}/arc-second-stopped"
  local second_out second_rc
  gw_id_before="$(docker inspect --format '{{.Id}}' arc-gateway-1)"

  # 4b(i). First folder running -> second folder refused before anything changes.
  set +e
  second_out="$(PATH="${wrap_bin}:$PATH" ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    bash -s -- \
      --non-interactive --skip-smoke --no-voice \
      --dir "$second_run_dir" \
      --version v4.1.0 --tarball-url "file://${work}/v4.1.0.tar.gz" \
      --username "admin" --password-file "${work}/pw.txt" \
      --url "http://127.0.0.1:18089" --port 18089 \
      --fold-ollama-url "http://host.docker.internal:11434" < "${DEPLOY_DIR}/install.sh" 2>&1)"
  second_rc=$?
  set -e
  [[ "$second_rc" == "1" ]] || { printf '%s\n' "$second_out" >&2; echo "FATAL: second folder while running expected rc 1, got ${second_rc}" >&2; exit 1; }
  grep -Fq "$install_dir" <<< "$second_out" || { printf '%s\n' "$second_out" >&2; echo "FATAL: running refusal did not name first folder" >&2; exit 1; }
  grep -Fq 'Docker Compose project "arc", running' <<< "$second_out" || { printf '%s\n' "$second_out" >&2; echo "FATAL: running refusal did not state running" >&2; exit 1; }
  grep -Fq "Nothing was changed." <<< "$second_out" || { printf '%s\n' "$second_out" >&2; echo "FATAL: running refusal missing Nothing was changed." >&2; exit 1; }
  [[ ! -e "$second_run_dir" ]] || { echo "FATAL: second folder was created despite running refusal" >&2; exit 1; }
  [[ "$(docker inspect --format '{{.Id}}' arc-gateway-1)" == "$gw_id_before" ]] || { echo "FATAL: first install gateway container changed on running refusal" >&2; exit 1; }
  [[ "$(sha256sum "${install_dir}/.env" | awk '{print $1}')" == "$env_hash_before" ]] || { echo "FATAL: first install .env changed on running refusal" >&2; exit 1; }
  curl -fsS 'http://127.0.0.1:18080/health' >/dev/null || { echo "FATAL: first install stopped answering after running refusal" >&2; exit 1; }

  # Same-folder re-run via symlink while running still works.
  local install_link="${work}/arc-install-link"
  ln -s "$install_dir" "$install_link"
  PATH="${wrap_bin}:$PATH" ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    bash -s -- \
      --non-interactive \
      --dir "$install_link" \
      --version v4.1.0 --tarball-url "file://${work}/v4.1.0.tar.gz" \
      --password "SHOULD-NOT-WRITE" < "${DEPLOY_DIR}/install.sh"
  [[ "$(sha256sum "${install_dir}/.env" | awk '{print $1}')" == "$env_hash_before" ]] || { echo "FATAL: .env changed on symlink same-folder re-run" >&2; exit 1; }
  rm -f "$install_link"

  # 4b(ii). First folder stopped (`docker compose stop`) -> second folder still refused; same-folder re-run still works.
  (
    cd "$install_dir"
    docker compose stop >/dev/null
  )
  set +e
  second_out="$(PATH="${wrap_bin}:$PATH" ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    bash -s -- \
      --non-interactive --skip-smoke --no-voice \
      --dir "$second_stop_dir" \
      --version v4.1.0 --tarball-url "file://${work}/v4.1.0.tar.gz" \
      --username "admin" --password-file "${work}/pw.txt" \
      --url "http://127.0.0.1:18089" --port 18089 \
      --fold-ollama-url "http://host.docker.internal:11434" < "${DEPLOY_DIR}/install.sh" 2>&1)"
  second_rc=$?
  set -e
  [[ "$second_rc" == "1" ]] || { printf '%s\n' "$second_out" >&2; echo "FATAL: second folder while stopped expected rc 1, got ${second_rc}" >&2; exit 1; }
  grep -Fq "$install_dir" <<< "$second_out" || { printf '%s\n' "$second_out" >&2; echo "FATAL: stopped refusal did not name first folder" >&2; exit 1; }
  grep -Fq 'Docker Compose project "arc", stopped' <<< "$second_out" || { printf '%s\n' "$second_out" >&2; echo "FATAL: stopped refusal did not state stopped" >&2; exit 1; }
  grep -Fq "Nothing was changed." <<< "$second_out" || { printf '%s\n' "$second_out" >&2; echo "FATAL: stopped refusal missing Nothing was changed." >&2; exit 1; }
  grep -Fq "docker compose up -d --force-recreate" <<< "$second_out" || { printf '%s\n' "$second_out" >&2; echo "FATAL: stopped refusal missing --force-recreate move hint" >&2; exit 1; }
  [[ ! -e "$second_stop_dir" ]] || { echo "FATAL: second folder was created despite stopped refusal" >&2; exit 1; }
  [[ "$(docker inspect --format '{{.Id}}' arc-gateway-1)" == "$gw_id_before" ]] || { echo "FATAL: first install gateway container changed on stopped refusal" >&2; exit 1; }
  [[ "$(docker inspect --format '{{.State.Status}}' arc-gateway-1)" == "exited" ]] || { echo "FATAL: first install gateway should still be exited" >&2; exit 1; }
  [[ "$(sha256sum "${install_dir}/.env" | awk '{print $1}')" == "$env_hash_before" ]] || { echo "FATAL: first install .env changed on stopped refusal" >&2; exit 1; }

  # Same-folder re-run while stopped still reports already installed without altering .env.
  PATH="${wrap_bin}:$PATH" ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    bash -s -- \
      --non-interactive \
      --dir "$install_dir" \
      --version v4.1.0 --tarball-url "file://${work}/v4.1.0.tar.gz" \
      --password "SHOULD-NOT-WRITE" < "${DEPLOY_DIR}/install.sh"
  [[ "$(sha256sum "${install_dir}/.env" | awk '{print $1}')" == "$env_hash_before" ]] || { echo "FATAL: .env changed on same-folder stopped re-run" >&2; exit 1; }

  # 4b(iii). Move test (stop -> mv -> up -d --force-recreate): verify working_dir updates,
  #          same-folder re-run in moved dir passes, and installing into the old path is refused
  #          naming the moved folder. Also verify installing into the old path BEFORE recreating
  #          is refused too (stale working_dir without .env).
  local moved_dir="${work}/arc-moved"
  mv "$install_dir" "$moved_dir"
  INNER_INSTALL_DIR="$moved_dir"
  set +e
  second_out="$(PATH="${wrap_bin}:$PATH" ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    bash -s -- \
      --non-interactive --skip-smoke --no-voice \
      --dir "$install_dir" \
      --version v4.1.0 --tarball-url "file://${work}/v4.1.0.tar.gz" \
      --username "admin" --password-file "${work}/pw.txt" \
      --url "http://127.0.0.1:18089" --port 18089 \
      --fold-ollama-url "http://host.docker.internal:11434" < "${DEPLOY_DIR}/install.sh" 2>&1)"
  second_rc=$?
  set -e
  [[ "$second_rc" == "1" ]] || { printf '%s\n' "$second_out" >&2; echo "FATAL: old path before --force-recreate expected rc 1, got ${second_rc}" >&2; exit 1; }
  [[ ! -e "$install_dir" ]] || { echo "FATAL: old path was recreated before --force-recreate" >&2; exit 1; }

  (
    cd "$moved_dir"
    docker compose up -d --force-recreate >/dev/null
  )
  local moved_workdir
  moved_workdir="$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' arc-gateway-1)"
  [[ "$moved_workdir" == "$moved_dir" ]] || { echo "FATAL: expected working_dir=${moved_dir} after --force-recreate, got ${moved_workdir}" >&2; exit 1; }
  PATH="${wrap_bin}:$PATH" ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    bash -s -- \
      --non-interactive \
      --dir "$moved_dir" \
      --version v4.1.0 --tarball-url "file://${work}/v4.1.0.tar.gz" \
      --password "SHOULD-NOT-WRITE" < "${DEPLOY_DIR}/install.sh"
  set +e
  second_out="$(PATH="${wrap_bin}:$PATH" ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    bash -s -- \
      --non-interactive --skip-smoke --no-voice \
      --dir "$install_dir" \
      --version v4.1.0 --tarball-url "file://${work}/v4.1.0.tar.gz" \
      --username "admin" --password-file "${work}/pw.txt" \
      --url "http://127.0.0.1:18089" --port 18089 \
      --fold-ollama-url "http://host.docker.internal:11434" < "${DEPLOY_DIR}/install.sh" 2>&1)"
  second_rc=$?
  set -e
  [[ "$second_rc" == "1" ]] || { printf '%s\n' "$second_out" >&2; echo "FATAL: old path after move expected rc 1, got ${second_rc}" >&2; exit 1; }
  grep -Fq "$moved_dir" <<< "$second_out" || { printf '%s\n' "$second_out" >&2; echo "FATAL: old path after move did not name moved folder" >&2; exit 1; }
  [[ ! -e "$install_dir" ]] || { echo "FATAL: old path was created after move refusal" >&2; exit 1; }

  # Move back to install_dir for the upgrade and restore steps below.
  (
    cd "$moved_dir"
    docker compose stop >/dev/null
  )
  mv "$moved_dir" "$install_dir"
  INNER_INSTALL_DIR="$install_dir"
  (
    cd "$install_dir"
    docker compose up -d --force-recreate >/dev/null
  )
  echo "Verified 4b: second folder refused while running/stopped, symlink re-run passed, and move (--force-recreate) updated working_dir cleanly."

  echo "=== [DinD 5/8] Upgrade v4.1.0 -> v4.2.0 with real backup and appended TRAEFIK_IMAGE override on Docker 29 ==="
  # Append an explicit TRAEFIK_IMAGE override to .env (leaving install.sh's original default line above it,
  # matching `echo TRAEFIK_IMAGE=... >> .env` where compose-go uses the last line).
  printf 'TRAEFIK_IMAGE=%s\n' "$user_traefik_override" >> "${install_dir}/.env"
  PATH="${wrap_bin}:$PATH" ARC_UPGRADE_SKIP_NOTES_API=1 \
    ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    "${install_dir}/upgrade.sh" v4.2.0 --backup --tarball-url "file://${work}/v4.2.0.tar.gz"

  # Verify the appended TRAEFIK_IMAGE override survived untouched in .env and on the running traefik container.
  local env_traefik_last env_traefik_count running_traefik
  env_traefik_last="$(grep '^TRAEFIK_IMAGE=' "${install_dir}/.env" | tail -n 1 || true)"
  env_traefik_count="$(grep -c '^TRAEFIK_IMAGE=' "${install_dir}/.env" || true)"
  running_traefik="$(docker inspect --format '{{.Config.Image}}' arc-traefik-1)"
  [[ "$env_traefik_last" == "TRAEFIK_IMAGE=${user_traefik_override}" ]] || { echo "FATAL: appended TRAEFIK_IMAGE override lost in .env (got: ${env_traefik_last})" >&2; exit 1; }
  [[ "$env_traefik_count" == "2" ]] || { echo "FATAL: expected both TRAEFIK_IMAGE lines untouched (got count: ${env_traefik_count})" >&2; exit 1; }
  ! grep -Fq 'traefik:v3.6.99-target-default' "${install_dir}/.env" || { echo "FATAL: target TRAEFIK_IMAGE default overwrote appended override" >&2; exit 1; }
  [[ "$running_traefik" == "$user_traefik_override" ]] || { echo "FATAL: running traefik image mismatch (got: ${running_traefik}, want: ${user_traefik_override})" >&2; exit 1; }
  echo "Verified appended TRAEFIK_IMAGE override (${user_traefik_override}) survived upgrade on Docker ${srv_ver} and passed smoke-check."

  # Wait briefly for v4.2.0 container boot to update migration.marker
  sleep 2
  local m_after fold_after
  m_after="$(docker run --rm -v arc_player-one-state:/s:ro "$BASE_ALPINE" cat /s/migration.marker)"
  fold_after="$(docker run --rm -v arc_fold-data:/f:ro "$BASE_ALPINE" cat /f/fold.version)"
  [[ "$m_after" == "migrated-to:4.2.0" ]] || { echo "FATAL: expected migrated-to:4.2.0, got $m_after" >&2; exit 1; }
  [[ "$fold_after" == "0.6.5" ]] || { echo "FATAL: expected fold 0.6.5, got $fold_after" >&2; exit 1; }

  echo "=== [DinD 6/8] Downgrade refusal + full restore back to v4.1.0 ==="
  if PATH="${wrap_bin}:$PATH" "${install_dir}/upgrade.sh" v4.1.0 >/dev/null 2>&1; then
    echo "FATAL: downgrade without --restore should have failed" >&2
    exit 1
  fi

  local backup_dir
  backup_dir="$(find "${install_dir}/backups" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  [[ -n "$backup_dir" ]] || { echo "FATAL: backup dir not found" >&2; exit 1; }

  PATH="${wrap_bin}:$PATH" "${install_dir}/restore.sh" "$backup_dir" --yes

  sleep 2
  local m_restored fold_restored keyring_restored
  m_restored="$(docker run --rm -v arc_player-one-state:/s:ro "$BASE_ALPINE" cat /s/migration.marker)"
  fold_restored="$(docker run --rm -v arc_fold-data:/f:ro "$BASE_ALPINE" cat /f/fold.version)"
  keyring_restored="$(docker run --rm -v arc_player-one-home:/h:ro "$BASE_ALPINE" cat /h/vault-keys/keyring.json)"

  [[ "$m_restored" == "migrated-to:4.1.0" ]] || { echo "FATAL: expected restored 4.1.0, got $m_restored" >&2; exit 1; }
  [[ "$fold_restored" == "0.6.4" ]] || { echo "FATAL: expected restored fold 0.6.4, got $fold_restored" >&2; exit 1; }
  grep -Fq '"keyring_origin_version": "4.1.0"' <<< "$keyring_restored" || { echo "FATAL: keyring missing after restore" >&2; exit 1; }

  echo "=== [DinD 7/8] Leftover-volume refusal after down + non-root Docker-absent install -> real sudo -n docker smoke-check + hand-run unreachable-Docker warnings ==="
  # Take down containers WITHOUT -v first and verify a second folder is still refused on leftover volumes.
  (
    cd "$install_dir"
    docker compose --profile fold --profile voice-bot down >/dev/null 2>&1 || true
  )
  local second_vol_dir="${work}/arc-second-volumes"
  set +e
  second_out="$(PATH="${wrap_bin}:$PATH" ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    bash -s -- \
      --non-interactive --skip-smoke --no-voice \
      --dir "$second_vol_dir" \
      --version v4.1.0 --tarball-url "file://${work}/v4.1.0.tar.gz" \
      --username "admin" --password-file "${work}/pw.txt" \
      --url "http://127.0.0.1:18089" --port 18089 \
      --fold-ollama-url "http://host.docker.internal:11434" < "${DEPLOY_DIR}/install.sh" 2>&1)"
  second_rc=$?
  set -e
  [[ "$second_rc" == "1" ]] || { printf '%s\n' "$second_out" >&2; echo "FATAL: second folder with leftover volumes expected rc 1, got ${second_rc}" >&2; exit 1; }
  grep -Fq "arc_player-one-home" <<< "$second_out" || { printf '%s\n' "$second_out" >&2; echo "FATAL: leftover-volume refusal did not name arc_player-one-home" >&2; exit 1; }
  grep -Fq "arc_player-one-state" <<< "$second_out" || { printf '%s\n' "$second_out" >&2; echo "FATAL: leftover-volume refusal did not name arc_player-one-state" >&2; exit 1; }
  [[ ! -e "$second_vol_dir" ]] || { echo "FATAL: second folder was created despite leftover volumes" >&2; exit 1; }

  # Same-folder re-run and --upgrade --dry-run AFTER `docker compose down` still work.
  PATH="${wrap_bin}:$PATH" ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    bash -s -- \
      --non-interactive \
      --dir "$install_dir" \
      --version v4.1.0 --tarball-url "file://${work}/v4.1.0.tar.gz" \
      --password "SHOULD-NOT-WRITE" < "${DEPLOY_DIR}/install.sh"
  PATH="${wrap_bin}:$PATH" ARC_UPGRADE_SKIP_NOTES_API=1 \
    ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    bash -s -- \
      --upgrade v4.2.0 --dry-run --skip-smoke \
      --dir "$install_dir" --tarball-url "file://${work}/v4.2.0.tar.gz" < "${DEPLOY_DIR}/install.sh"

  # Remove Arc volumes with down -v, then verify an unrelated Compose project named `arc`
  # is refused cleanly with non-Arc wording and without touching its container.
  (
    cd "$install_dir"
    docker compose --profile fold --profile voice-bot down -v >/dev/null 2>&1 || true
  )
  local unrel_dir="${work}/unrelated-arc" unrel_blocked="${work}/arc-blocked-unrelated" unrel_cid
  mkdir -p "$unrel_dir"
  cat > "${unrel_dir}/docker-compose.yml" <<EOF
name: arc
services:
  sleeper:
    image: ${BASE_ALPINE}
    command: ["sleep", "300"]
EOF
  (
    cd "$unrel_dir"
    docker compose up -d >/dev/null
  )
  unrel_cid="$(docker inspect --format '{{.Id}}' arc-sleeper-1)"
  set +e
  second_out="$(PATH="${wrap_bin}:$PATH" ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    bash -s -- \
      --non-interactive --skip-smoke --no-voice \
      --dir "$unrel_blocked" \
      --version v4.1.0 --tarball-url "file://${work}/v4.1.0.tar.gz" \
      --username "admin" --password-file "${work}/pw.txt" \
      --url "http://127.0.0.1:18089" --port 18089 \
      --fold-ollama-url "http://host.docker.internal:11434" < "${DEPLOY_DIR}/install.sh" 2>&1)"
  second_rc=$?
  set -e
  [[ "$second_rc" == "1" ]] || { printf '%s\n' "$second_out" >&2; echo "FATAL: unrelated project named arc expected rc 1, got ${second_rc}" >&2; exit 1; }
  grep -Fq 'another Docker Compose project named "arc"' <<< "$second_out" || { printf '%s\n' "$second_out" >&2; echo "FATAL: unrelated project refusal missing non-Arc wording" >&2; exit 1; }
  ! grep -Fq "down -v" <<< "$second_out" || { printf '%s\n' "$second_out" >&2; echo "FATAL: unrelated project refusal must not suggest down -v" >&2; exit 1; }
  [[ ! -e "$unrel_blocked" ]] || { echo "FATAL: blocked folder created for unrelated project" >&2; exit 1; }
  [[ "$(docker inspect --format '{{.Id}}' arc-sleeper-1)" == "$unrel_cid" ]] || { echo "FATAL: unrelated sleeper container changed" >&2; exit 1; }
  (
    cd "$unrel_dir"
    docker compose down -v >/dev/null 2>&1 || true
  )
  printf '{"tag_name": "v4.1.0"}\n' > "${mock_www}/repos/1p-dev/arc/releases/latest"

  # Ensure real sudo and a non-root user outside the docker group exist inside the DinD container.
  if ! command -v sudo >/dev/null 2>&1; then
    if command -v apk >/dev/null 2>&1; then
      apk add --no-cache sudo >/dev/null
    else
      echo "FATAL: sudo is required inside the DinD container for step 7" >&2
      exit 1
    fi
  fi
  local real_sudo
  real_sudo="$(command -v sudo)"
  if ! id arcuser >/dev/null 2>&1; then
    if command -v useradd >/dev/null 2>&1; then
      useradd -m -u 1001 -s /bin/bash arcuser
    else
      adduser -D -u 1001 -s /bin/bash arcuser
    fi
  fi
  mkdir -p /etc/sudoers.d
  printf 'Defaults:arcuser !requiretty\narcuser ALL=(root) NOPASSWD: ALL\n' > /etc/sudoers.d/arcuser
  chmod 0440 /etc/sudoers.d/arcuser
  if ! grep -qE '^[@#]includedir[[:space:]]+/etc/sudoers\.d' /etc/sudoers; then
    printf '\n@includedir /etc/sudoers.d\n' >> /etc/sudoers
  fi

  # Verify the non-root user truly cannot talk to /var/run/docker.sock without sudo.
  chmod 660 /var/run/docker.sock
  if "$real_sudo" -u arcuser env -u SUDO_USER -u SUDO_UID -u SUDO_GID -u SUDO_COMMAND \
    PATH="${wrap_bin}:/usr/local/bin:/usr/bin:/bin" docker info >/dev/null 2>&1; then
    echo "FATAL: non-root user arcuser could reach /var/run/docker.sock without sudo" >&2
    exit 1
  fi

  local nonroot_work="${work}/nonroot"
  local nonroot_home="${nonroot_work}/home"
  local nonroot_install_dir="${nonroot_work}/arc-install"
  local nonroot_dabs_bin="${nonroot_work}/dabs-bin"
  local nonroot_pw="${nonroot_work}/pw.txt"
  local nonroot_sudo_log="${nonroot_work}/sudo.log"
  INNER_NONROOT_INSTALL_DIR="$nonroot_install_dir"
  mkdir -p "$nonroot_home" "$nonroot_dabs_bin"
  cp "${DEPLOY_DIR}/install.sh" "${nonroot_work}/install.sh"
  chmod 644 "${nonroot_work}/install.sh"
  cp "${dabs_bin}/curl" "${nonroot_dabs_bin}/curl"
  chmod 755 "${nonroot_dabs_bin}/curl"
  # shellcheck disable=SC2016
  printf "p'w\$x #1\n" > "$nonroot_pw"
  chmod 600 "$nonroot_pw"
  : > "$nonroot_sudo_log"

  # Shim sudo: intercepts get-docker.sh and usermod (leaving arcuser out of the docker
  # group in this shell, matching pre-relogin Linux/WSL2) and delegates docker calls to
  # real sudo with all flags (including -n) preserved so real sudo -n hits real Docker 29.
  cat > "${nonroot_dabs_bin}/sudo" <<EOF
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "\$*" >> "${nonroot_sudo_log}"
sudo_flags=()
while [[ "\${1:-}" == -* ]]; do
  sudo_flags+=("\$1")
  shift
done
if [[ "\${1:-}" == "sh" && "\${2:-}" == *get-docker.sh ]]; then
  cp "${wrap_bin}/docker" "${nonroot_dabs_bin}/docker"
  chmod 755 "${nonroot_dabs_bin}/docker"
  exit 0
fi
if [[ "\${1:-}" == "usermod" ]]; then
  exit 0
fi
if [[ "\${1:-}" == "docker" ]]; then
  shift
  exec "${real_sudo}" \${sudo_flags[@]+"\${sudo_flags[@]}"} "${nonroot_dabs_bin}/docker" "\$@"
fi
exec "${real_sudo}" \${sudo_flags[@]+"\${sudo_flags[@]}"} "\$@"
EOF
  chmod 755 "${nonroot_dabs_bin}/sudo"

  chown -R arcuser:arcuser "$nonroot_work"
  for util in bash sh tar gzip gunzip openssl awk sed grep tr head tail cut wc cat cp mv rm mkdir chmod stat df uname id mktemp env find date dirname basename sha256sum python3 sleep sort install ls ln touch readlink; do
    if command -v "$util" >/dev/null 2>&1; then
      ln -sf "$(command -v "$util")" "${nonroot_dabs_bin}/${util}"
    fi
  done

  # 7a. Fresh piped install as non-root arcuser with Docker absent -> install.sh sets
  #     USE_SUDO_DOCKER=1 and smoke-check.sh runs all 13 checks via real `sudo -n docker`.
  local nonroot_out nonroot_rc
  set +e
  nonroot_out="$("$real_sudo" -u arcuser env -u SUDO_USER -u SUDO_UID -u SUDO_GID -u SUDO_COMMAND \
    HOME="$nonroot_home" USER="arcuser" PATH="$nonroot_dabs_bin" \
    ARC_INSTALL_OS_OVERRIDE=linux ARC_INSTALL_MEM_MIB_OVERRIDE=16384 ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    bash -s -- \
      --non-interactive --install-docker \
      --dir "$nonroot_install_dir" \
      --api-base-url "$mock_base" \
      --release-base-url "$mock_base" \
      --username "admin" \
      --password-file "$nonroot_pw" \
      --url "http://127.0.0.1:18082" \
      --port 18082 \
      --fold-ollama-url "http://host.docker.internal:11434" \
      --with-fold --no-voice < "${nonroot_work}/install.sh" 2>&1)"
  nonroot_rc=$?
  set -e
  if (( nonroot_rc != 0 )); then
    printf '%s\n' "$nonroot_out" >&2
    echo "FATAL: non-root install failed (rc=${nonroot_rc})" >&2
    exit 1
  fi
  for svc in traefik ui gateway search-indexer; do
    grep -Fq "[PASS] Compose service '${svc}' is running" <<< "$nonroot_out" || { printf '%s\n' "$nonroot_out" >&2; echo "FATAL: non-root install smoke-check missed service '${svc}'" >&2; exit 1; }
  done
  grep -Fq "[PASS] Fold container /health returned 200" <<< "$nonroot_out" || { printf '%s\n' "$nonroot_out" >&2; echo "FATAL: non-root install smoke-check missed Fold /health" >&2; exit 1; }
  grep -Fq "[PASS] Fold has an embedding provider" <<< "$nonroot_out" || { printf '%s\n' "$nonroot_out" >&2; echo "FATAL: non-root install smoke-check missed Fold embedding provider" >&2; exit 1; }
  grep -Fq "[PASS] Fold process environment received all expected Fold and provider settings" <<< "$nonroot_out" || { printf '%s\n' "$nonroot_out" >&2; echo "FATAL: non-root install smoke-check missed Fold PID 1 env" >&2; exit 1; }
  grep -Fq "Summary: 13 passed, 0 failed" <<< "$nonroot_out" || { printf '%s\n' "$nonroot_out" >&2; echo "FATAL: non-root install smoke-check did not pass all 13 checks" >&2; exit 1; }
  grep -Fq "Arc is up at http://localhost:18082" <<< "$nonroot_out" || { printf '%s\n' "$nonroot_out" >&2; echo "FATAL: non-root install smoke-check missing clean closing line" >&2; exit 1; }
  grep -Fq -- "-n docker compose -f ${nonroot_install_dir}/docker-compose.yml ps --services --status running" "$nonroot_sudo_log" || { cat "$nonroot_sudo_log" >&2; echo "FATAL: smoke-check did not invoke sudo -n docker compose" >&2; exit 1; }
  grep -Fq -- "-n docker inspect -f {{.State.StartedAt}}" "$nonroot_sudo_log" || { cat "$nonroot_sudo_log" >&2; echo "FATAL: smoke-check did not invoke sudo -n docker inspect" >&2; exit 1; }
  echo "Verified 7a: non-root Docker-absent install ran all 13 smoke checks via real sudo -n docker."

  # 7b. Hand-run ./smoke-check.sh as non-root arcuser without sudo -> real Docker 29
  #     permission denied on /var/run/docker.sock -> 7 [WARN] lines, no clean pass.
  local hand_out hand_rc
  set +e
  hand_out="$("$real_sudo" -u arcuser env -u SUDO_USER -u SUDO_UID -u SUDO_GID -u SUDO_COMMAND \
    HOME="$nonroot_home" USER="arcuser" PATH="$nonroot_dabs_bin" \
    "${nonroot_install_dir}/smoke-check.sh" 2>&1)"
  hand_rc=$?
  set -e
  [[ "$hand_rc" == "0" ]] || { printf '%s\n' "$hand_out" >&2; echo "FATAL: hand-run smoke-check as arcuser expected rc 0, got ${hand_rc}" >&2; exit 1; }
  grep -Fq "cannot reach Docker: permission denied" <<< "$hand_out" || { printf '%s\n' "$hand_out" >&2; echo "FATAL: hand-run smoke-check did not diagnose real Docker permission denied" >&2; exit 1; }
  grep -Fq "sudo ./smoke-check.sh" <<< "$hand_out" || { printf '%s\n' "$hand_out" >&2; echo "FATAL: hand-run smoke-check missing sudo ./smoke-check.sh hint" >&2; exit 1; }
  grep -Fq "Summary: 6 passed, 0 failed, 7 warning(s)" <<< "$hand_out" || { printf '%s\n' "$hand_out" >&2; echo "FATAL: hand-run smoke-check expected 6/0/7 summary" >&2; exit 1; }
  ! grep -Fq "Arc is up at" <<< "$hand_out" || { printf '%s\n' "$hand_out" >&2; echo "FATAL: hand-run smoke-check printed clean 'Arc is up' with 7 unchecked lines" >&2; exit 1; }
  echo "Verified 7b: hand-run smoke-check as non-root user warned on all 7 unreachable Docker checks."

  # 7c. SMOKE_USE_SUDO_DOCKER=1 when real sudo -n requires a password -> returns at once
  #     without hanging, diagnoses password-required, hints sudo ./smoke-check.sh.
  printf 'Defaults:arcuser !requiretty\narcuser ALL=(root) ALL\n' > /etc/sudoers.d/arcuser
  chmod 0440 /etc/sudoers.d/arcuser
  "$real_sudo" -u arcuser "$real_sudo" -k >/dev/null 2>&1 || true
  local pwreq_out pwreq_rc
  set +e
  pwreq_out="$("$real_sudo" -u arcuser env -u SUDO_USER -u SUDO_UID -u SUDO_GID -u SUDO_COMMAND \
    HOME="$nonroot_home" USER="arcuser" PATH="$nonroot_dabs_bin" SMOKE_USE_SUDO_DOCKER=1 \
    "${nonroot_install_dir}/smoke-check.sh" </dev/null 2>&1)"
  pwreq_rc=$?
  set -e
  [[ "$pwreq_rc" == "0" ]] || { printf '%s\n' "$pwreq_out" >&2; echo "FATAL: sudo -n password-required smoke-check expected rc 0, got ${pwreq_rc}" >&2; exit 1; }
  grep -Fq "sudo needs a password to reach Docker" <<< "$pwreq_out" || { printf '%s\n' "$pwreq_out" >&2; echo "FATAL: smoke-check did not diagnose real sudo -n password required" >&2; exit 1; }
  grep -Fq "run: sudo ./smoke-check.sh" <<< "$pwreq_out" || { printf '%s\n' "$pwreq_out" >&2; echo "FATAL: password-required smoke-check missing sudo ./smoke-check.sh hint" >&2; exit 1; }
  grep -Fq "Summary: 6 passed, 0 failed, 7 warning(s)" <<< "$pwreq_out" || { printf '%s\n' "$pwreq_out" >&2; echo "FATAL: password-required smoke-check expected 6/0/7 summary" >&2; exit 1; }
  ! grep -Fq "Arc is up at" <<< "$pwreq_out" || { printf '%s\n' "$pwreq_out" >&2; echo "FATAL: password-required smoke-check printed clean 'Arc is up'" >&2; exit 1; }
  echo "Verified 7c: real sudo -n password-required failed fast without hanging and warned on all 7 checks."

  echo "=== [DinD 8/8] Helper container (deploy/Dockerfile.installer): install -> upgrade --backup -> streamed restore ==="
  (
    cd "$nonroot_install_dir"
    docker compose --profile fold --profile voice-bot down -v >/dev/null 2>&1 || true
  )

  # Build the real deploy/Dockerfile.installer image and verify GNU tar + TAR_OPTIONS.
  local helper_img="arc-installer-test:local"
  docker build -q -f "${DEPLOY_DIR}/Dockerfile.installer" -t "$helper_img" "${DEPLOY_DIR}" >/dev/null
  local helper_tar_ver helper_tar_opts
  helper_tar_ver="$(docker run --rm "$helper_img" tar --version)"
  grep -Fq "GNU tar" <<< "$helper_tar_ver" || { echo "FATAL: helper image tar is not GNU tar (${helper_tar_ver})" >&2; exit 1; }
  helper_tar_opts="$(docker run --rm "$helper_img" printenv TAR_OPTIONS)"
  [[ "$helper_tar_opts" == "--no-same-owner" ]] || { echo "FATAL: helper image TAR_OPTIONS expected --no-same-owner, got ${helper_tar_opts}" >&2; exit 1; }

  # Prepare a helper-side docker wrapper that only no-ops `docker compose ... pull` for local stand-in images.
  local helper_wrap_bin="${work}/helper-wrap-bin"
  local helper_install_dir="${work}/helper-arc-install"
  local helper_pw="${work}/helper-pw.txt"
  INNER_HELPER_INSTALL_DIR="$helper_install_dir"
  mkdir -p "$helper_wrap_bin" "$helper_install_dir"
  cat > "${helper_wrap_bin}/docker" <<'EOF'
#!/usr/bin/env bash
if [[ "${1:-}" == "compose" ]]; then
  for a in "$@"; do
    if [[ "$a" == "pull" ]]; then
      exit 0
    fi
  done
fi
exec /usr/local/bin/docker "$@"
EOF
  chmod 755 "${helper_wrap_bin}/docker"
  # shellcheck disable=SC2016
  printf "p'w\$x #1\n" > "$helper_pw"
  chmod 600 "$helper_pw"

  # Build a v4.2.0 tarball pinned to the pulled Traefik image for the containerised upgrade check.
  make_dind_tarball "4.2.0" "0.6.5" "${work}/v4.2.0-helper.tar.gz" "${work}/stage-420-helper" "$TRAEFIK_IMAGE_REAL"

  # Assert /arc does not exist on the DinD host, proving restore streams over stdin rather than host bind-mounting /arc.
  [[ ! -e /arc ]] || { echo "FATAL: expected /arc not to exist on DinD host" >&2; exit 1; }

  # 8a. Fresh install from inside the ephemeral helper container with ARC_IN_CONTAINER=1.
  local helper_inst_out
  helper_inst_out="$(docker run --rm -w /arc \
    --add-host=host.docker.internal:host-gateway \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "${helper_install_dir}:/arc" \
    -v "${helper_wrap_bin}:/helper-wrap:ro" \
    -v "${work}/v4.1.0.tar.gz:/tarballs/v4.1.0.tar.gz:ro" \
    -v "${helper_pw}:/secrets/pw.txt:ro" \
    -e "PATH=/helper-wrap:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    -e ARC_IN_CONTAINER=1 \
    -e 'ARC_HOST_DIR=C:\Users\alice\arc' \
    -e ARC_INSTALL_OS_OVERRIDE=linux \
    -e ARC_INSTALL_MEM_MIB_OVERRIDE=16384 \
    -e ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    "$helper_img" \
    bash /opt/arc/install.sh \
      --non-interactive \
      --dir /arc \
      --tarball-url file:///tarballs/v4.1.0.tar.gz \
      --username admin \
      --password-file /secrets/pw.txt \
      --url http://localhost:18083 \
      --port 18083 \
      --fold-ollama-url http://host.docker.internal:11434 \
      --with-fold --no-voice)"
  grep -Fq 'cd "C:\Users\alice\arc"' <<< "$helper_inst_out" || { echo "FATAL: helper install missing Windows host dir" >&2; exit 1; }
  grep -Fq '.\upgrade.cmd <new-version>' <<< "$helper_inst_out" || { echo "FATAL: helper install missing Windows upgrade.cmd line" >&2; exit 1; }
  grep -Fq '"Start Docker Desktop when you sign in to your computer"' <<< "$helper_inst_out" || { echo "FATAL: helper install missing Docker Desktop sign-in guidance" >&2; exit 1; }
  ! grep -Fq '&&' <<< "$helper_inst_out" || { echo "FATAL: helper install printed && in Windows output" >&2; exit 1; }
  grep -Fq "Summary: 13 passed, 0 failed" <<< "$helper_inst_out" || { echo "FATAL: helper install smoke-check did not pass all 13 checks" >&2; exit 1; }
  for f in install.ps1 upgrade.cmd restore.cmd smoke-check.cmd; do
    [[ -f "${helper_install_dir}/${f}" ]] || { echo "FATAL: helper install did not extract ${f}" >&2; exit 1; }
  done
  local helper_host_health
  helper_host_health="$(curl -fsS http://127.0.0.1:18083/health)"
  grep -Fq '"version": "4.1.0"' <<< "$helper_host_health" || { echo "FATAL: host health check after helper install failed (${helper_host_health})" >&2; exit 1; }

  # 8b. Upgrade v4.1.0 -> v4.2.0 --backup from inside a fresh ephemeral helper container.
  docker run --rm -w /arc \
    --add-host=host.docker.internal:host-gateway \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "${helper_install_dir}:/arc" \
    -v "${helper_wrap_bin}:/helper-wrap:ro" \
    -v "${work}/v4.2.0-helper.tar.gz:/tarballs/v4.2.0.tar.gz:ro" \
    -e "PATH=/helper-wrap:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    -e ARC_IN_CONTAINER=1 \
    -e ARC_UPGRADE_SKIP_NOTES_API=1 \
    -e ARC_INSTALL_MEM_MIB_OVERRIDE=16384 \
    -e ARC_INSTALL_DISK_GIB_OVERRIDE=100 \
    "$helper_img" \
    bash /arc/upgrade.sh --dir /arc v4.2.0 --backup --tarball-url file:///tarballs/v4.2.0.tar.gz

  sleep 2
  local helper_m_after helper_fold_after
  helper_m_after="$(docker run --rm -v arc_player-one-state:/s:ro "$BASE_ALPINE" cat /s/migration.marker)"
  helper_fold_after="$(docker run --rm -v arc_fold-data:/f:ro "$BASE_ALPINE" cat /f/fold.version)"
  [[ "$helper_m_after" == "migrated-to:4.2.0" ]] || { echo "FATAL: helper upgrade expected migrated-to:4.2.0, got ${helper_m_after}" >&2; exit 1; }
  [[ "$helper_fold_after" == "0.6.5" ]] || { echo "FATAL: helper upgrade expected fold 0.6.5, got ${helper_fold_after}" >&2; exit 1; }

  # 8c. Restore from relative backups/<folder> from inside a fresh ephemeral helper container.
  local helper_backup_dir helper_backup_name
  helper_backup_dir="$(find "${helper_install_dir}/backups" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  [[ -n "$helper_backup_dir" ]] || { echo "FATAL: helper upgrade backup dir not found" >&2; exit 1; }
  helper_backup_name="$(basename "$helper_backup_dir")"

  docker run --rm -w /arc \
    --add-host=host.docker.internal:host-gateway \
    -v /var/run/docker.sock:/var/run/docker.sock \
    -v "${helper_install_dir}:/arc" \
    -v "${helper_wrap_bin}:/helper-wrap:ro" \
    -e "PATH=/helper-wrap:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    -e ARC_IN_CONTAINER=1 \
    "$helper_img" \
    bash /arc/restore.sh --dir /arc "backups/${helper_backup_name}" --yes

  sleep 2
  local helper_m_restored helper_fold_restored
  helper_m_restored="$(docker run --rm -v arc_player-one-state:/s:ro "$BASE_ALPINE" cat /s/migration.marker)"
  helper_fold_restored="$(docker run --rm -v arc_fold-data:/f:ro "$BASE_ALPINE" cat /f/fold.version)"
  [[ "$helper_m_restored" == "migrated-to:4.1.0" ]] || { echo "FATAL: helper restore expected migrated-to:4.1.0, got ${helper_m_restored}" >&2; exit 1; }
  [[ "$helper_fold_restored" == "0.6.4" ]] || { echo "FATAL: helper restore expected fold 0.6.4, got ${helper_fold_restored}" >&2; exit 1; }
  echo "Verified 8: helper container built from Dockerfile.installer completed install, upgrade --backup, and streamed restore on Docker ${srv_ver}."

  echo "=== DinD HARNESS PASSED (install Docker-absent -> idempotent re-run -> upgrade with backup -> downgrade guard -> full restore -> non-root sudo -n smoke-check -> helper container) ==="
}

if [[ "${1:-}" == "--in-daemon" ]]; then
  run_in_daemon
else
  run_outer_dind
fi
