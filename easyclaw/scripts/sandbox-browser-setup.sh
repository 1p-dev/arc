#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
IMAGE_NAME="${EASY_BROWSER_LOGIN_DOCKER_IMAGE:-easy-browser-login:bookworm-slim}"
KEEPER_LABEL="easy.browser-login.image-keeper=true"

docker build -t "${IMAGE_NAME}" -f "${ROOT_DIR}/Dockerfile.sandbox-browser" "${ROOT_DIR}"

image_id="$(docker image inspect --format '{{.Id}}' "${IMAGE_NAME}")"
keeper_name="easy-browser-login-image-keeper-${image_id#sha256:}"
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
