#!/usr/bin/env bash
# Prove the UI image's framing headers against a running nginx.
#
#   scripts/ci/ui-image-framing-smoke.sh <image-ref>
#   EASY_UI_SMOKE_BASE=https://tenant.example scripts/ci/ui-image-framing-smoke.sh
#
# The second form asserts the same things against a UI that is already running
# -- a deployed tenant, a port-forward -- and skips the container handling and
# `nginx -t`, which need a local image. That is how to confirm a roll actually
# carried the policy, and how this script's own assertions were exercised on a
# machine with no Docker.
#
# The route rule lives in an nginx `map` (ui/nginx/default.conf), and
# platform-tests/unit/ui-image-framing-headers.test.ts evaluates that map the
# way nginx does and holds it to the gateway's answer. What no test in this
# repository can do is prove nginx PARSES the file, that the `include` in each
# location really carries the headers past nginx's add_header inheritance rule,
# or that an empty `$easy_x_frame_options` really omits the header rather than
# sending an empty one. Those are nginx behaviours, and only nginx settles
# them. This runs the built image and reads the responses.
#
# It is a shell script rather than steps inside the workflow so the operator
# can run the same check against any image on a machine that has Docker, which
# the dev sandbox does not (easy-32).
set -euo pipefail

IMAGE="${1:-}"
BASE="${EASY_UI_SMOKE_BASE:-}"
if [ -z "$IMAGE" ] && [ -z "$BASE" ]; then
  echo "usage: ui-image-framing-smoke.sh <image-ref>   (or set EASY_UI_SMOKE_BASE)" >&2
  exit 2
fi

# Kept in step with RIDER_EXTENSION_ORIGINS in
# runtime/src/gateway/rider-extension-origins.ts, which owns the list.
# platform-tests/unit/ui-image-framing-headers.test.ts fails if this drifts.
RIDER_ORIGIN="chrome-extension://mgbdfalmfeebcdbdkcjpjiekeebegdfb"
LOCKED="frame-ancestors 'none'"
RIDER="frame-ancestors ${RIDER_ORIGIN}"

NAME="easy-ui-framing-smoke-$$"
cleanup() { [ -n "$IMAGE" ] && docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT

if [ -n "$IMAGE" ]; then
  echo "== starting $IMAGE"
  docker run -d --name "$NAME" -p 127.0.0.1:0:80 "$IMAGE" >/dev/null
  PORT="$(docker port "$NAME" 80/tcp | head -1 | sed 's/.*://')"
  BASE="http://127.0.0.1:${PORT}"
fi

echo "== waiting for it to answer on $BASE"
up=""
for _ in $(seq 1 60); do
  if curl -fsS -o /dev/null "$BASE/"; then
    up=1
    break
  fi
  sleep 1
done
if [ -z "$up" ]; then
  echo "FAIL: nothing answered at $BASE" >&2
  [ -n "$IMAGE" ] && docker logs "$NAME" >&2 || true
  exit 1
fi

# nginx's own verdict on the config it is running. A container that answers is
# not proof the config parsed: a fatal error would have stopped it, but an
# `include` of a missing file or a directive in the wrong context is worth
# hearing about in nginx's own words.
if [ -n "$IMAGE" ]; then
  echo "== nginx -t"
  docker exec "$NAME" nginx -t
fi

fails=0

# Whether the response carries a header at all, whatever its value. Kept apart
# from header_of because the two differ on exactly the case this script exists
# to settle: the Rider routes are supposed to OMIT X-Frame-Options, and nginx
# omits a header whose value evaluates to the empty string. If that behaviour
# were ever wrong the routes would carry `X-Frame-Options:` with an empty
# value, which header_of alone reports as absent and would pass a check that
# should fail.
has_header() {
  printf '%s\n' "$1" | tr -d '\r' | grep -qiE "^$2:"
}

# The value of one response header, case-insensitively, or the empty string
# when the response does not carry it.
header_of() {
  printf '%s\n' "$1" | tr -d '\r' | awk -v want="$2" '
    BEGIN { want = tolower(want) }
    {
      colon = index($0, ":")
      if (colon == 0) next
      if (tolower(substr($0, 1, colon - 1)) != want) next
      value = substr($0, colon + 1)
      sub(/^[ \t]+/, "", value)
      print value
    }'
}

# check <path> <expected CSP> <expected X-Frame-Options, or ABSENT>
#
# --path-as-is because curl resolves `..` in a path before sending otherwise,
# and a dot-segment case that curl has already normalised proves nothing.
check() {
  local path="$1" want_csp="$2" want_xfo="$3"
  local headers csp xfo status
  headers="$(curl -sS -D - -o /dev/null --path-as-is "${BASE}${path}")"
  status="$(printf '%s\n' "$headers" | head -1 | tr -d '\r')"
  csp="$(header_of "$headers" "Content-Security-Policy")"
  xfo="$(header_of "$headers" "X-Frame-Options")"

  if [ "$csp" != "$want_csp" ]; then
    echo "FAIL ${path}" >&2
    echo "  Content-Security-Policy expected: ${want_csp}" >&2
    echo "                          received: ${csp:-<absent>}" >&2
    fails=$((fails + 1))
    return
  fi
  if [ "$want_xfo" = "ABSENT" ]; then
    if has_header "$headers" "X-Frame-Options"; then
      echo "FAIL ${path}" >&2
      echo "  X-Frame-Options expected to be absent, received: '${xfo}'" >&2
      fails=$((fails + 1))
      return
    fi
  elif [ "$xfo" != "$want_xfo" ]; then
    echo "FAIL ${path}" >&2
    echo "  X-Frame-Options expected: ${want_xfo}" >&2
    echo "                  received: ${xfo:-<absent>}" >&2
    fails=$((fails + 1))
    return
  fi
  echo "ok   ${path}  [${status}]"
}

echo "== the ordinary UI is framed by nobody"
check "/" "$LOCKED" "DENY"
check "/chat" "$LOCKED" "DENY"
check "/admin" "$LOCKED" "DENY"
check "/chat/main" "$LOCKED" "DENY"
check "/chat/main?presentation=full" "$LOCKED" "DENY"
# Locations that set a Cache-Control of their own. nginx's add_header is NOT
# additive across contexts, so these are the routes that lose the policy the
# moment the `include` goes missing from a location block -- silently, with a
# 200 and no header. They are the reason this smoke exists.
check "/manifest.json" "$LOCKED" "DENY"
check "/assets/deliberately-missing.js" "$LOCKED" "DENY"
check "/favicon.svg" "$LOCKED" "DENY"

echo "== the Rider presentations, and only those, are framed by the extension"
check "/rider?presentation=sidebar" "$RIDER" "ABSENT"
check "/chat?presentation=compact" "$RIDER" "ABSENT"
check "/rider/view?presentation=viewer" "$RIDER" "ABSENT"
check "/rider/main?presentation=sidebar&surface=rider-browser" "$RIDER" "ABSENT"

echo "== a dot segment does not dress another page up as a Rider route"
check "/chat/%2e%2e/admin?presentation=compact" "$LOCKED" "DENY"
check "/chat/../admin?presentation=compact" "$LOCKED" "DENY"
check "/chatter?presentation=compact" "$LOCKED" "DENY"
check "/admin/gateway?presentation=compact" "$LOCKED" "DENY"

if [ "$fails" -gt 0 ]; then
  echo >&2
  echo "${fails} framing-header assertion(s) failed -- this image must not ship" >&2
  exit 1
fi

echo
echo "all framing-header assertions passed"
