#!/usr/bin/env bash
# Prove the UI image's framing headers against a running nginx.
#
#   scripts/ci/ui-image-framing-smoke.sh <image-ref>
#   PLAYER_ONE_UI_SMOKE_BASE=https://tenant.example scripts/ci/ui-image-framing-smoke.sh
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
# or that an empty `$player_one_x_frame_options` really omits the header rather than
# sending an empty one. Those are nginx behaviours, and only nginx settles
# them. This runs the built image and reads the responses.
#
# It is a shell script rather than steps inside the workflow so the operator
# can run the same check against any image on a machine that has Docker, which
# the dev sandbox does not (easy-32).
set -euo pipefail

IMAGE="${1:-}"
BASE="${PLAYER_ONE_UI_SMOKE_BASE:-}"
if [ -z "$IMAGE" ] && [ -z "$BASE" ]; then
  echo "usage: ui-image-framing-smoke.sh <image-ref>   (or set PLAYER_ONE_UI_SMOKE_BASE)" >&2
  exit 2
fi

# The policy is GENERATED into the image at build time from the gateway's own
# functions (runtime/scripts/generate-ui-nginx-policy.ts), so nothing is
# hard-coded here: the expected values are read out of the image and the tests
# assert that nginx actually SERVES what was generated. The other half -- that
# what was generated equals what the gateway sends -- is asserted against
# buildControlUiCspHeader in
# platform-tests/unit/ui-image-security-headers.test.ts. Neither check is
# circular on its own terms, and together they close the loop.

NAME="player-one-ui-framing-smoke-$$"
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

  echo "== the generated policy in the image"
  docker exec "$NAME" cat /etc/nginx/player-one/policy-maps.conf
  # The chart's drop-in directory has to exist and be empty in a stock image,
  # or a tenant that never sets extra frame ancestors gets a config that will
  # not load once the chart mounts into a path nginx was not told about.
  docker exec "$NAME" sh -c 'test -d /etc/nginx/player-one/extra.d' \
    || { echo "FAIL: /etc/nginx/player-one/extra.d is missing from the image" >&2; exit 1; }

  GENERATED_LOCKED="$(docker exec "$NAME" sed -n 's/^    default  "\(default-src.*\)";$/\1/p' /etc/nginx/player-one/policy-maps.conf)"
  GENERATED_SIDEKICK="$(docker exec "$NAME" sed -n 's/^    1        "\(default-src.*\)";$/\1/p' /etc/nginx/player-one/policy-maps.conf | sed 's/\$player_one_tenant_frame_ancestors//')"
  [ -n "$GENERATED_LOCKED" ] && [ -n "$GENERATED_SIDEKICK" ] \
    || { echo "FAIL: could not read the generated CSP out of the image" >&2; exit 1; }
fi

fails=0

# Whether the response carries a header at all, whatever its value. Kept apart
# from header_of because the two differ on exactly the case this script exists
# to settle: the Sidekick routes are supposed to OMIT X-Frame-Options, and nginx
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
  local headers csp xfo status robots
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
  # The control UI is never meant to be found in search. The same included file
  # carries it, so it goes missing on exactly the Cache-Control locations above
  # if an `include` is dropped -- the reason every path checks it, not just "/".
  robots="$(header_of "$headers" "X-Robots-Tag")"
  if [ "$robots" != "noindex, nofollow" ]; then
    echo "FAIL ${path}" >&2
    echo "  X-Robots-Tag expected: noindex, nofollow" >&2
    echo "               received: ${robots:-<absent>}" >&2
    fails=$((fails + 1))
    return
  fi
  echo "ok   ${path}  [${status}]"
}

echo "== the ordinary UI is framed by nobody"
check "/" "$GENERATED_LOCKED" "DENY"
check "/chat" "$GENERATED_LOCKED" "DENY"
check "/admin" "$GENERATED_LOCKED" "DENY"
check "/chat/main" "$GENERATED_LOCKED" "DENY"
check "/chat/main?presentation=full" "$GENERATED_LOCKED" "DENY"
# Locations that set a Cache-Control of their own. nginx's add_header is NOT
# additive across contexts, so these are the routes that lose the policy the
# moment the `include` goes missing from a location block -- silently, with a
# 200 and no header. They are the reason this smoke exists.
check "/manifest.json" "$GENERATED_LOCKED" "DENY"
check "/assets/deliberately-missing.js" "$GENERATED_LOCKED" "DENY"
check "/favicon.svg" "$GENERATED_LOCKED" "DENY"

echo "== the Sidekick presentations, and only those, are framed by the extension"
check "/sidekick?presentation=sidebar" "$GENERATED_SIDEKICK" "ABSENT"
check "/chat?presentation=compact" "$GENERATED_SIDEKICK" "ABSENT"
check "/sidekick/view?presentation=viewer" "$GENERATED_SIDEKICK" "ABSENT"
check "/sidekick/main?presentation=sidebar&surface=sidekick-browser" "$GENERATED_SIDEKICK" "ABSENT"
# The flag is a whole query parameter, wherever it sits in the query.
check "/chat/main?surface=sidekick-browser&presentation=compact" "$GENERATED_SIDEKICK" "ABSENT"

echo "== a dot segment does not dress another page up as a Sidekick route"
check "/chat/%2e%2e/admin?presentation=compact" "$GENERATED_LOCKED" "DENY"
check "/chat/../admin?presentation=compact" "$GENERATED_LOCKED" "DENY"
check "/chatter?presentation=compact" "$GENERATED_LOCKED" "DENY"
check "/admin/gateway?presentation=compact" "$GENERATED_LOCKED" "DENY"
check "/chat/main?xpresentation=compact" "$GENERATED_LOCKED" "DENY"
check "/chat/main?presentation=compactly" "$GENERATED_LOCKED" "DENY"

# The check that says the UI still LOADS rather than merely that a header is
# present. The CSP pins the SHA-256 of each inline <script> in index.html, so
# if the generator hashed a different document from the one nginx serves, every
# page dies on a CSP violation with a blank screen and nothing in the response
# to say why. index.html is served from three files -- the plain one and the
# .br and .gz copies Vite pre-compresses -- and brotli_static/gzip_static pick
# between them by Accept-Encoding, so all three have to hash the same.
echo "== the served document matches the hashes the CSP pins"

# The inline <script> bodies of an HTML document, one SHA-256 per line, in the
# same way computeInlineScriptHashes does it: scripts without a src attribute,
# and one scan that passes over comments and style blocks, so a "<script>" in a
# comment's prose is text, not a script (INLINE_SCRIPT_SCAN in control-ui-csp.ts).
inline_script_hashes() {
  python3 - "$1" <<'PYEOF'
import base64, hashlib, re, sys
html = open(sys.argv[1], encoding="utf-8").read()
scan = re.compile(
    r"<!--(?:-?>|.*?(?:--!?>|$))"
    r"|<style(?:\s[^>]*)?>.*?(?:</style\s*>|$)"
    r"|<script(?:\s[^>]*)?>(.*?)</script>",
    re.I | re.S,
)
for m in scan.finditer(html):
    if m.group(1) is None:
        continue
    open_tag = m.group(0)[: m.group(0).index(">") + 1]
    if re.search(r"\bsrc\s*=", open_tag, re.I):
        continue
    body = m.group(1)
    if not body:
        continue
    print("sha256-" + base64.b64encode(hashlib.sha256(body.encode()).digest()).decode())
PYEOF
}

csp_of() {
  curl -sS -D - -o /dev/null --path-as-is "${BASE}$1" | tr -d '\r' \
    | awk 'BEGIN{IGNORECASE=1} /^content-security-policy:/ { sub(/^[^:]*: */, ""); print }'
}

served_csp="$(csp_of /)"
prev_body=""
prev_enc=""
for enc in identity gzip br; do
  body="$(mktemp)"
  hdr="$(mktemp)"
  # --compressed makes curl decode whatever Content-Encoding comes back.
  curl -sS --compressed -H "Accept-Encoding: ${enc}" -D "$hdr" -o "$body" "${BASE}/"
  got_enc="$(tr -d '\r' < "$hdr" | awk 'BEGIN{IGNORECASE=1} /^content-encoding:/ { sub(/^[^:]*: */, ""); print }')"
  got_enc="${got_enc:-identity}"
  echo "ok   / as ${enc} -> Content-Encoding: ${got_enc}"

  if [ -n "$prev_body" ] && ! cmp -s "$prev_body" "$body"; then
    echo "FAIL index.html differs between encodings ${prev_enc} and ${enc}" >&2
    echo "  the pre-compressed copy is not the document that was hashed" >&2
    fails=$((fails + 1))
  fi

  hashes="$(inline_script_hashes "$body")"
  # An empty list would make this loop vacuous and the CSP's hash pinning
  # pointless, and a broken extractor looks exactly like a clean pass. It is
  # the whole check, so treat "nothing to compare" as a failure.
  if [ -z "$hashes" ]; then
    echo "FAIL no inline <script> found in the served index.html (${enc})" >&2
    echo "  the CSP pins hashes, so a document with none means the extractor" >&2
    echo "  broke or the boot script is gone; either way nothing was verified" >&2
    fails=$((fails + 1))
  fi

  while read -r h; do
    [ -n "$h" ] || continue
    case "$served_csp" in
      *"'${h}'"*) echo "ok   inline script ${h} is pinned in the served CSP (${enc})" ;;
      *)
        echo "FAIL the served CSP does not pin an inline script of the served index.html" >&2
        echo "  encoding: ${enc}" >&2
        echo "  hash:     ${h}" >&2
        echo "  csp:      ${served_csp}" >&2
        fails=$((fails + 1))
        ;;
    esac
  done <<EOF
$hashes
EOF

  [ -n "$prev_body" ] && rm -f "$prev_body"
  prev_body="$body"
  prev_enc="$enc"
  rm -f "$hdr"
done
rm -f "$prev_body"


if [ "$fails" -gt 0 ]; then
  echo >&2
  echo "${fails} framing-header assertion(s) failed -- this image must not ship" >&2
  exit 1
fi

echo
echo "all framing-header assertions passed"
