#!/usr/bin/env bash
#
# The boot rehearsal matrix: prove in Docker that an existing tenant updates
# to this commit seamlessly, that a fresh install -- a k8s tenant or a
# home-default box -- is born on the Player One names, and that a migrated bare-metal
# host keeps working through both spellings.
#
#   bash scripts/boot-matrix/run.sh
#
# See scripts/boot-matrix/README.md for what each shape models, the pass
# criteria, and the approximations the fixtures make.
#
# Exits non-zero if ANY check fails. Every check writes verbatim evidence into
# the run directory it names on the last line.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
HARNESS_DIR="$REPO_ROOT/scripts/boot-matrix"

SHAPES_ARG="${BOOT_MATRIX_SHAPES:-all}"
# A CPU ceiling for every boot container (`docker run --cpus`), so a boot is
# measured under a tenant's limit: a k8s tenant runs on 1 CPU, a hosted runner
# offers 4, and a boot's event-loop blocks scale with the difference. ONE CPU BY
# DEFAULT (operator decision, 2026-09-25, #857): a boot timed on four cores
# hides exactly the regressions a tenant feels. `--cpus none` (or 0, or an
# empty BOOT_MATRIX_CPUS) lifts the ceiling.
CPUS="${BOOT_MATRIX_CPUS-1}"
OUT_DIR=""
IMAGE=""
DO_BUILD=1
KEEP=0
READY_TIMEOUT="${BOOT_MATRIX_READY_TIMEOUT:-300}"
SETTLE_QUIET="${BOOT_MATRIX_SETTLE_QUIET:-20}"
SETTLE_MAX="${BOOT_MATRIX_SETTLE_MAX:-180}"

while [ $# -gt 0 ]; do
  case "$1" in
    --shape) SHAPES_ARG="$2"; shift 2 ;;
    --cpus) CPUS="$2"; shift 2 ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    --image) IMAGE="$2"; shift 2 ;;
    --no-build) DO_BUILD=0; shift ;;
    --keep) KEEP=1; shift ;;
    -h|--help) sed -n '2,15p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

SHA="$(git -C "$REPO_ROOT" rev-parse --short HEAD)"
STAMP="$(date -u '+%Y%m%dT%H%M%SZ')"
[ -n "$OUT_DIR" ] || OUT_DIR="$REPO_ROOT/.local/boot-matrix/$STAMP-$SHA"
[ -n "$IMAGE" ] || IMAGE="player-one-boot-matrix:$SHA"
FIXTURES_ROOT="$OUT_DIR/fixtures"

mkdir -p "$OUT_DIR"
case "$CPUS" in none|unlimited|0) CPUS="" ;; esac
echo "boot-matrix: sha=$SHA image=$IMAGE out=$OUT_DIR cpus=${CPUS:-unlimited}"

log() { printf '%s [boot-matrix] %s\n' "$(date -u '+%H:%M:%SZ')" "$*"; }

# ── The image ───────────────────────────────────────────────────────
if [ "$DO_BUILD" = 1 ]; then
  log "building $IMAGE (runtime-assets on a public node base)"
  BUILD_START=$(date +%s)
  docker build --progress=plain \
    -f "$HARNESS_DIR/Dockerfile" \
    --target boot-matrix-runtime \
    --build-arg "BUILD_COMMIT=$SHA" \
    -t "$IMAGE" \
    "$REPO_ROOT" > "$OUT_DIR/build.log" 2>&1
  BUILD_SECONDS=$(( $(date +%s) - BUILD_START ))
  log "build finished in ${BUILD_SECONDS}s"
else
  BUILD_SECONDS=0
  log "skipping build (--no-build); using $IMAGE"
fi
printf '%s\n' "$BUILD_SECONDS" > "$OUT_DIR/build-seconds.txt"
docker image inspect "$IMAGE" --format '{{.Id}}' > "$OUT_DIR/image-id.txt"

# ── Shape definitions ───────────────────────────────────────────────
# Each shape declares its bind mounts, its environment, the entry it boots
# with, the home the naming probe inspects, and the persistent roots the
# byte-level snapshot covers.
shape_setup() {
  local shape="$1" fx="$2"
  MOUNTS=(); ENVS=(); ENTRY=(); ENTRY_ARGS=(); PROBE_HOME="/home/node"; ROOTS=()
  case "$shape" in
    tenant171)
      # The k8s tenant layout: the PVC home and the chart-pinned state dir are
      # two mounts, and the state dir is env-pinned by the image itself
      # (ENV PLAYER_ONE_STATE_DIR=/data/state), so the Player One-name step is refused on
      # BOTH of its independent conditions.
      MOUNTS=(-v "$fx/state:/data/state" -v "$fx/home:/home/node/.1p")
      ENVS=(-e "PLAYER_ONE_CONFIG_DIR=/home/node/.1p")
      ENTRY=()  # the shipped CMD: sh /app/deploy/start.sh
      ROOTS=(/data/state /home/node/.1p)
      ;;
    tenant-fresh)
      # A brand-new k8s tenant: tenant171's layout exactly, with both roots
      # empty. The container pre-flight seeds the config here before the runtime
      # runs, so this is the shape that proves which NAME a fresh tenant is born
      # with. The state dir is env-pinned by the image and the home is a
      # mountpoint, so the Player One-name alias step is refused on both of its
      # independent conditions -- as it is on a real tenant.
      MOUNTS=(-v "$fx/state:/data/state" -v "$fx/home:/home/node/.1p")
      ENVS=(-e "PLAYER_ONE_CONFIG_DIR=/home/node/.1p")
      ENTRY=()  # the shipped CMD: sh /app/deploy/start.sh
      ROOTS=(/data/state /home/node/.1p)
      ;;
    fresh)
      # A home-default install with nothing on disk. Same environment as the
      # bare-metal shape (no path env, no bundled root), and `--allow-
      # unconfigured` because there is no config yet to carry
      # `gateway.mode: local` -- which is the point: the startup-auth persist
      # is what CREATES the config, and the name it creates is the resolver's
      # fresh-install default.
      MOUNTS=(-v "$fx/home:/home/node")
      ENVS=(
        -e "PLAYER_ONE_STATE_DIR=" -e "PLAYER_ONE_STATE_DIR="
        -e "PLAYER_ONE_CONFIG_DIR=" -e "PLAYER_ONE_CONFIG_DIR="
        -e "PLAYER_ONE_CONFIG_PATH=" -e "PLAYER_ONE_CONFIG_PATH="
        -e "PLAYER_ONE_HOME=" -e "PLAYER_ONE_HOME="
        -e "NODE_COMPILE_CACHE=/tmp/node-compile-cache"
        -e "PLAYER_ONE_BUNDLED_PLUGIN_ROOT=/opt/empty-app"
      )
      ENTRY=(--entrypoint sh)
      ENTRY_ARGS=(-c 'exec su -s /bin/sh node -c "exec env PLAYER_ONE_NO_RESPAWN=1 PLAYER_ONE_SUPERVISED=1 node /app/1p.mjs gateway --bind loopback --port 18789 --allow-unconfigured"')
      ROOTS=(/home/node)
      ;;
    baremetal)
      # A migrated bare-metal host: no path env at all, no mountpoint under the
      # home, and no bundled-plugin root (a bare-metal box has no /app), so the
      # container shaping does not qualify -- the same fixture condition the
      # shipped unit spec uses for its bare-metal case.
      MOUNTS=(-v "$fx/home:/home/node")
      ENVS=(
        -e "PLAYER_ONE_STATE_DIR=" -e "PLAYER_ONE_STATE_DIR="
        -e "PLAYER_ONE_CONFIG_DIR=" -e "PLAYER_ONE_CONFIG_DIR="
        -e "PLAYER_ONE_CONFIG_PATH=" -e "PLAYER_ONE_CONFIG_PATH="
        -e "PLAYER_ONE_HOME=" -e "PLAYER_ONE_HOME="
        -e "NODE_COMPILE_CACHE=/tmp/node-compile-cache"
        -e "PLAYER_ONE_BUNDLED_PLUGIN_ROOT=/opt/empty-app"
      )
      # The systemd-unit entry, not the container start script: a bare-metal
      # host has no start.sh and no container pre-flight in front of it.
      # `--bind loopback` because this install has no control-UI origins
      # configured; a non-loopback bind refuses to start without them, which is
      # the runtime working as designed and nothing to do with a boot rehearsal
      # (the tenant seed carries those origins, so the tenant shape binds lan).
      ENTRY=(--entrypoint sh)
      ENTRY_ARGS=(-c 'exec su -s /bin/sh node -c "exec env PLAYER_ONE_NO_RESPAWN=1 PLAYER_ONE_SUPERVISED=1 node /app/1p.mjs gateway --bind loopback --port 18789"')
      ROOTS=(/home/node)
      ;;
    *) echo "unknown shape: $shape" >&2; exit 2 ;;
  esac
}

# ── One boot ────────────────────────────────────────────────────────
boot_once() {
  local shape="$1" n="$2" fx="$3" dir="$4"
  local name="bm-${shape}-b${n}-$$"
  docker rm -f "$name" >/dev/null 2>&1 || true

  local -a args=(run -d --name "$name" "${MOUNTS[@]}" "${ENVS[@]}")
  if [ -n "$CPUS" ]; then args+=(--cpus "$CPUS"); fi
  if [ "${#ENTRY[@]}" -gt 0 ]; then
    args+=("${ENTRY[@]}" "$IMAGE" "${ENTRY_ARGS[@]}")
  else
    args+=("$IMAGE")
  fi
  local started
  started=$(date +%s)
  docker "${args[@]}" > "$dir/container-id-boot$n.txt"

  # Readiness: the runtime's own /health, polled from inside the container.
  local ready="timeout" code="" elapsed=0
  while [ "$elapsed" -lt "$READY_TIMEOUT" ]; do
    if ! docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null | grep -q true; then
      ready="container-exited"
      break
    fi
    code=$(docker exec "$name" curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18789/health 2>/dev/null || true)
    if [ "$code" = "200" ]; then ready="ready"; break; fi
    sleep 3
    elapsed=$(( $(date +%s) - started ))
  done
  local ready_seconds=$(( $(date +%s) - started ))

  # /health answers long before the boot settles, so a byte-level no-op claim
  # has to wait for the log to go quiet before anything is snapshotted.
  local quiet_since size last_size settle_elapsed
  last_size=-1; quiet_since=$(date +%s)
  while :; do
    size=$(docker logs "$name" 2>&1 | wc -c)
    if [ "$size" != "$last_size" ]; then last_size="$size"; quiet_since=$(date +%s); fi
    settle_elapsed=$(( $(date +%s) - started ))
    if [ $(( $(date +%s) - quiet_since )) -ge "$SETTLE_QUIET" ]; then break; fi
    if [ "$settle_elapsed" -ge "$SETTLE_MAX" ]; then break; fi
    sleep 3
  done

  docker logs "$name" > "$dir/boot$n.log" 2>&1 || true
  printf 'ready=%s http=%s seconds=%s settled_after=%ss\n' \
    "$ready" "${code:-none}" "$ready_seconds" "$settle_elapsed" > "$dir/ready$n.txt"
  docker inspect -f '{{.State.ExitCode}} {{.State.Running}} {{.State.OOMKilled}}' "$name" \
    > "$dir/state$n.txt" 2>/dev/null || true

  docker stop -t 30 "$name" >/dev/null 2>&1 || true
  if [ "$KEEP" = 0 ]; then docker rm -f "$name" >/dev/null 2>&1 || true; fi
  log "$shape boot$n: $(cat "$dir/ready$n.txt")"
}

# A throwaway container over the SAME mounts and env: root, so it reads the
# mode-700 directories a real boot creates, and the shipped resolver, so the
# naming answers come from the product rather than from this script.
probe_into() {
  local dir="$1" label="$2"
  docker run --rm "${MOUNTS[@]}" "${ENVS[@]}" -v "$HARNESS_DIR:/harness:ro" \
    --entrypoint node "$IMAGE" /harness/lib/probe.mjs "$PROBE_HOME" \
    > "$dir/probe-$label.json" 2>"$dir/probe-$label.err" || true
}

snapshot_into() {
  local dir="$1" label="$2"
  docker run --rm "${MOUNTS[@]}" "${ENVS[@]}" -v "$HARNESS_DIR:/harness:ro" \
    --entrypoint node "$IMAGE" /harness/lib/snapshot.mjs "${ROOTS[@]}" \
    > "$dir/snapshot-$label.json" 2>"$dir/snapshot-$label.err" || true
}

# The fresh and baremetal shapes boot as `node` straight from the unit entry,
# with no start.sh in front to take ownership of the home, so the fixture must
# already belong to node, as a real host's home belongs to its service user.
# Built by the runner's own user, it did not on a hosted runner (uid 1001 there,
# node is 1000), and every boot died on `EACCES: mkdir /home/node/.1p`
# (#857: the first real rehearsal since 2026-09-03). The dev box never showed
# it because its user is uid 1000. The tenant shapes need nothing: start.sh
# runs as root and takes ownership itself.
give_fixture_to_node() {
  local fx="$1"
  docker run --rm -v "$fx:/fx" --entrypoint chown "$IMAGE" -R node:node /fx >/dev/null 2>&1 \
    || log "could not give $fx to node; its boots may not be able to write their home"
}

reclaim_fixture() {
  local fx="$1"
  docker run --rm -v "$fx:/fx" --entrypoint chown "$IMAGE" \
    -R "$(id -u):$(id -g)" /fx >/dev/null 2>&1 || true
}

run_shape() {
  local shape="$1"
  local dir="$OUT_DIR/$shape"
  local fx="$FIXTURES_ROOT/$shape"
  mkdir -p "$dir"
  log "$shape: building fixture"
  node "$HARNESS_DIR/lib/fixtures.mjs" "$shape" "$fx" > "$dir/fixture-root.txt"
  ( cd "$fx" && find . -printf '%y %p\n' | sort ) > "$dir/fixture-listing.txt"

  shape_setup "$shape" "$fx"
  case "$shape" in fresh|baremetal) give_fixture_to_node "$fx" ;; esac
  probe_into "$dir" "before"
  snapshot_into "$dir" "before"

  # Three boots, not two. Boot 1 must converge; boot 2 is the no-op the
  # operator's condition asks for; boot 3 exists because a container's
  # built-in-agent seeding can leave ONE more per-boot writer to settle (the
  # `tools-denied` deny-list writer, recorded as pre-existing by the 1.1
  # matrix on 2026-09-02). Without a third boot a lagging writer and a writer
  # that never settles look identical.
  for n in 1 2 3; do
    boot_once "$shape" "$n" "$fx" "$dir"
    probe_into "$dir" "after-boot$n"
    snapshot_into "$dir" "after-boot$n"
  done

  reclaim_fixture "$fx"
}

case "$SHAPES_ARG" in
  all) SHAPES=(tenant171 tenant-fresh fresh baremetal) ;;
  *) IFS=',' read -r -a SHAPES <<< "$SHAPES_ARG" ;;
esac

for shape in "${SHAPES[@]}"; do
  run_shape "$shape"
done

# ── Verdict ─────────────────────────────────────────────────────────
set +e
node "$HARNESS_DIR/lib/check.mjs" "$OUT_DIR" "${SHAPES[@]}"
CHECK_RC=$?
set -e

if [ "$KEEP" = 0 ]; then
  rm -rf "$FIXTURES_ROOT" 2>/dev/null || true
fi

echo
echo "evidence: $OUT_DIR"
exit "$CHECK_RC"
