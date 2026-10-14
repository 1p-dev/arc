#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE_NAME="${PLAYER_ONE_BROWSER_LOGIN_DOCKER_IMAGE:-player-one-browser-login:bookworm-slim}"
KEEPER_LABEL="player-one.browser-login.image-keeper=true"
# Every build of Dockerfile.sandbox-browser carries this label.
IMAGE_LABEL="player-one.browser-login.image=true"

# The build the tag names before this rebuild moves it (#858). A rebuild under
# the same tag leaves that build untagged, and on a bare-metal host they piled
# up: 17 of them, about 1.2 GB each, before anyone noticed the disk.
previous_id="$(docker image inspect --format '{{.Id}}' "${IMAGE_NAME}" 2>/dev/null || true)"

docker build -t "${IMAGE_NAME}" -f "${ROOT_DIR}/Dockerfile.sandbox-browser" "${ROOT_DIR}"

image_id="$(docker image inspect --format '{{.Id}}' "${IMAGE_NAME}")"
keeper_name="player-one-browser-login-image-keeper-${image_id#sha256:}"
keeper_name="${keeper_name:0:63}"
keeper_id=""

while IFS= read -r container_id; do
  [ -n "${container_id}" ] || continue
  if [ "$(docker inspect --format '{{.Image}}' "${container_id}")" = "${image_id}" ]; then
    docker start "${container_id}" >/dev/null
    keeper_id="${container_id}"
    break
  fi
done < <(docker ps -aq --no-trunc --filter "label=${KEEPER_LABEL}")

if [ -z "${keeper_id}" ]; then
  docker rm -f "${keeper_name}" >/dev/null 2>&1 || true
  keeper_id="$(
    docker run -d \
      --name "${keeper_name}" \
      --label "${KEEPER_LABEL}" \
      --network none \
      --read-only \
      --restart unless-stopped \
      --entrypoint /bin/sh \
      "${IMAGE_NAME}" \
      -c 'exec sleep infinity'
  )"
fi

[ "$(docker inspect --format '{{.State.Running}}' "${keeper_id}")" = "true" ]
[ "$(docker inspect --format '{{.Image}}' "${keeper_id}")" = "${image_id}" ]

while IFS= read -r container_id; do
  [ -n "${container_id}" ] || continue
  [ "${container_id}" = "${keeper_id}" ] || docker rm -f "${container_id}" >/dev/null
done < <(docker ps -aq --no-trunc --filter "label=${KEEPER_LABEL}")

echo "Built and retained ${IMAGE_NAME} (${image_id})"

# Remove superseded builds of this image (#858), by id and only once no
# container (running or stopped) uses them: the previous build this rebuild
# untagged, and any untagged build still carrying this image's label (one kept
# earlier because a login session was using it). Never `docker image prune`:
# the host runs other services' containers and images. `docker image rm`
# without -f also refuses an id another tag still names. Never fatal: the new
# image is built and retained whatever happens here.
remove_superseded_image() {
  local id="$1" users
  users="$(docker ps -aq --no-trunc --filter "ancestor=${id}" 2>/dev/null || true)"
  if [ -n "${users}" ]; then
    echo "Kept superseded ${IMAGE_NAME} build ${id}: in use by $(grep -c . <<<"${users}") container(s)"
    return 0
  fi
  if docker image rm "${id}" >/dev/null 2>&1; then
    echo "Removed superseded ${IMAGE_NAME} build ${id}"
  else
    echo "Could not remove superseded ${IMAGE_NAME} build ${id}; left in place" >&2
  fi
}
superseded="$(
  {
    [ -z "${previous_id}" ] || [ "${previous_id}" = "${image_id}" ] || echo "${previous_id}"
    docker images -q --no-trunc --filter dangling=true --filter "label=${IMAGE_LABEL}" 2>/dev/null || true
  } | sort -u
)"
while IFS= read -r stale_id; do
  [ -n "${stale_id}" ] && [ "${stale_id}" != "${image_id}" ] || continue
  remove_superseded_image "${stale_id}"
done <<<"${superseded}"
