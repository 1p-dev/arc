#!/usr/bin/env bash
# Prove the UI image's framing headers against a running nginx.
#
#   scripts/ci/ui-image-framing-smoke.sh <image-ref>
#   PLAYER_ONE_UI_SMOKE_BASE=https://tenant.example \
#     PLAYER_ONE_UI_SMOKE_POLICY_MAPS=<policy-maps.conf it runs> \
#     scripts/ci/ui-image-framing-smoke.sh
#
# The second form asserts the same things against a UI that is already running
# -- a deployed tenant, a port-forward, a local nginx -- and skips the
# container handling and `nginx -t`, which need a local image. The expected
# CSP values are read from the policy-maps.conf that server runs, named by
# PLAYER_ONE_UI_SMOKE_POLICY_MAPS (or given directly as GENERATED_LOCKED and
# GENERATED_SIDEKICK). That is how to confirm a roll actually carried the
# policy, and how this script's own assertions were exercised on a machine
# with no Docker.
#
# Besides the headers it asserts the status of each kind of path (#9): a page
# of the app is a 200, a path the app has no page under is the shell with 404,
# and a missing file is a plain 404, never the shell.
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
  # sed reads the whole listing; `head -1` could close the pipe early, and under
  # pipefail docker's write error would fail the step.
  PORT="$(docker port "$NAME" 80/tcp | sed -n '1s/.*://p')"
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

  POLICY_MAPS_TEXT="$(docker exec "$NAME" cat /etc/nginx/player-one/policy-maps.conf)"
  # The 3D viewer's OpenCascade worker, by the version the image ships, so a
  # bump of the parser's version keeps this smoke honest without an edit.
  WORKER_PATH="$(docker exec "$NAME" sh -c 'ls /usr/share/nginx/html/assets/3d/occt-import-js@*/dist/occt-import-js-worker.js 2>/dev/null | head -n 1' | sed 's|^/usr/share/nginx/html||')"
elif [ -n "${PLAYER_ONE_UI_SMOKE_POLICY_MAPS:-}" ]; then
  POLICY_MAPS_TEXT="$(cat "$PLAYER_ONE_UI_SMOKE_POLICY_MAPS")"
fi

# The CSP values the generated map holds, read from the file the server runs.
# Without an image or a policy file they can still be given directly. The map
# is keyed by the presentation route and the 3D viewer's worker together:
# "default" is the locked UI, "10" a Sidekick presentation (it was "1" before
# the worker key joined it), "01" the worker script. Older maps say "1".
if [ -n "${POLICY_MAPS_TEXT:-}" ]; then
  # $player_one_ui_asset_sources is empty unless the start script switched a UI
  # asset origin on (ui/nginx/40-player-one-ui-asset-origin.sh), which this
  # smoke's container does not set.
  GENERATED_LOCKED="$(printf '%s\n' "$POLICY_MAPS_TEXT" | sed -n 's/^    default  "\(default-src.*\)";$/\1/p' | sed 's/\$player_one_ui_asset_sources//g')"
  GENERATED_SIDEKICK="$(printf '%s\n' "$POLICY_MAPS_TEXT" | sed -n 's/^    10\{0,1\} \{1,\}"\(default-src.*\)";$/\1/p' | sed 's/\$player_one_tenant_frame_ancestors//; s/\$player_one_ui_asset_sources//g')"
  GENERATED_WORKER="$(printf '%s\n' "$POLICY_MAPS_TEXT" | sed -n 's/^    01 \{1,\}"\(default-src.*\)";$/\1/p')"
fi
GENERATED_LOCKED="${GENERATED_LOCKED:-}"
GENERATED_SIDEKICK="${GENERATED_SIDEKICK:-}"
GENERATED_WORKER="${GENERATED_WORKER:-}"
WORKER_PATH="${WORKER_PATH:-}"
[ -n "$GENERATED_LOCKED" ] && [ -n "$GENERATED_SIDEKICK" ] || {
  echo "FAIL: could not read the generated CSP (from the image, PLAYER_ONE_UI_SMOKE_POLICY_MAPS, or GENERATED_LOCKED/GENERATED_SIDEKICK)" >&2
  exit 1
}

fails=0

# Whether the response carries a header at all, whatever its value. Kept apart
# from header_of because the two differ on exactly the case this script exists
# to settle: the Sidekick routes are supposed to OMIT X-Frame-Options, and nginx
# omits a header whose value evaluates to the empty string. If that behaviour
# were ever wrong the routes would carry `X-Frame-Options:` with an empty
# value, which header_of alone reports as absent and would pass a check that
# should fail.
has_header() {
  # No early-exiting reader in a pipe: under pipefail, grep -q closing the pipe
  # on its first match made printf's write error the pipeline's status.
  grep -iE "^$2:" <<<"${1//$'\r'/}" >/dev/null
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

# check <path> <expected CSP> <expected X-Frame-Options, or ABSENT> [<expected status>]
#
# --path-as-is because curl resolves `..` in a path before sending otherwise,
# and a dot-segment case that curl has already normalised proves nothing.
#
# The status is asserted when given. The headers are asserted whatever the
# status, because `always` is what carries them onto a 404 (#9).
check() {
  local path="$1" want_csp="$2" want_xfo="$3" want_status="${4:-}"
  local headers csp xfo status code robots
  headers="$(curl -sS -D - -o /dev/null --path-as-is "${BASE}${path}")"
  # The first line by parameter expansion: `printf | head -1` could fail on a
  # broken pipe under pipefail, which failed v4.0.8's UI build (2026-10-19).
  status="${headers%%$'\n'*}"
  status="${status%$'\r'}"
  code="$(printf '%s\n' "$status" | awk '{ print $2 }')"
  csp="$(header_of "$headers" "Content-Security-Policy")"
  xfo="$(header_of "$headers" "X-Frame-Options")"

  if [ -n "$want_status" ] && [ "$code" != "$want_status" ]; then
    echo "FAIL ${path}" >&2
    echo "  status expected: ${want_status}" >&2
    echo "         received: ${status:-<none>}" >&2
    fails=$((fails + 1))
    return
  fi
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
check "/" "$GENERATED_LOCKED" "DENY" 200
check "/chat" "$GENERATED_LOCKED" "DENY" 200
check "/admin" "$GENERATED_LOCKED" "DENY" 200
check "/chat/main" "$GENERATED_LOCKED" "DENY" 200
check "/chat/main?presentation=full" "$GENERATED_LOCKED" "DENY" 200
# Locations that set a Cache-Control of their own. nginx's add_header is NOT
# additive across contexts, so these are the routes that lose the policy the
# moment the `include` goes missing from a location block -- silently, with a
# 200 and no header. They are the reason this smoke exists.
check "/manifest.json" "$GENERATED_LOCKED" "DENY"
check "/manifest.webmanifest" "$GENERATED_LOCKED" "DENY" 200
check "/assets/deliberately-missing.js" "$GENERATED_LOCKED" "DENY" 404
check "/favicon.svg" "$GENERATED_LOCKED" "DENY"

echo "== /manifest.webmanifest carries the manifest MIME type"
manifest_hdrs="$(curl -sS -D - -o /dev/null --path-as-is "${BASE}/manifest.webmanifest")"
manifest_ctype="$(header_of "$manifest_hdrs" "Content-Type")"
case "$manifest_ctype" in
  application/manifest+json|application/manifest+json\;*)
    echo "ok   /manifest.webmanifest  [Content-Type: ${manifest_ctype}]"
    ;;
  *)
    echo "FAIL /manifest.webmanifest: Content-Type '${manifest_ctype:-<absent>}', expected application/manifest+json" >&2
    fails=$((fails + 1))
    ;;
esac

echo "== the Sidekick presentations, and only those, are framed by the extension"
check "/sidekick?presentation=sidebar" "$GENERATED_SIDEKICK" "ABSENT" 200
check "/chat?presentation=compact" "$GENERATED_SIDEKICK" "ABSENT" 200
check "/sidekick/view?presentation=viewer" "$GENERATED_SIDEKICK" "ABSENT" 200
check "/sidekick/main?presentation=sidebar&surface=sidekick-browser" "$GENERATED_SIDEKICK" "ABSENT" 200
# The flag is a whole query parameter, wherever it sits in the query.
check "/chat/main?surface=sidekick-browser&presentation=compact" "$GENERATED_SIDEKICK" "ABSENT" 200

echo "== the 3D viewer's worker script, and only it, runs under its own policy"
if [ -n "$GENERATED_WORKER" ] && [ -n "$WORKER_PATH" ]; then
  check "$WORKER_PATH" "$GENERATED_WORKER" "DENY" 200
  check "${WORKER_PATH}?v=1" "$GENERATED_WORKER" "DENY" 200
  # A lookalike beside it is an ordinary missing file under the locked policy.
  check "${WORKER_PATH%.js}.json" "$GENERATED_LOCKED" "DENY" 404
elif [ -n "$GENERATED_WORKER" ]; then
  echo "FAIL: the map holds a worker policy but the image ships no occt-import-js worker" >&2
  fails=$((fails + 1))
else
  echo "skip (this map has no worker policy)"
fi

echo "== a dot segment does not dress another page up as a Sidekick route"
check "/chat/%2e%2e/admin?presentation=compact" "$GENERATED_LOCKED" "DENY" 200
check "/chat/../admin?presentation=compact" "$GENERATED_LOCKED" "DENY" 200
# Not a page of the app either: the shell with 404, and still locked.
check "/chatter?presentation=compact" "$GENERATED_LOCKED" "DENY" 404
check "/rider/main?presentation=sidebar" "$GENERATED_LOCKED" "DENY" 404
check "/admin/gateway?presentation=compact" "$GENERATED_LOCKED" "DENY"
check "/chat/main?xpresentation=compact" "$GENERATED_LOCKED" "DENY"
check "/chat/main?presentation=compactly" "$GENERATED_LOCKED" "DENY"

# #9: an unknown page path used to answer 200 with the shell, so a broken file
# or download link looked delivered to anything reading the status. Which
# answer a miss gets is the generated $player_one_ui_fallback map in a
# try_files, then error_page for the 404 shell: request-lifecycle behaviour
# that only a running nginx settles, including whether `always` really carries
# the policy and Cache-Control onto those 404s.
echo "== a page of the app is a 200, a path nothing resolves is a 404 (#9)"
check "/admin/models/routing" "$GENERATED_LOCKED" "DENY" 200
check "/Chat/main" "$GENERATED_LOCKED" "DENY" 200
check "/project/knowledge" "$GENERATED_LOCKED" "DENY" 200
# Legacy paths redirect inside the app, so the app has to load.
check "/settings/models" "$GENERATED_LOCKED" "DENY" 200
check "/manage/vault/requests" "$GENERATED_LOCKED" "DENY" 200
check "/usage" "$GENERATED_LOCKED" "DENY" 200
check "/this-path-does-not-exist-xyz123" "$GENERATED_LOCKED" "DENY" 404
check "/v1/models" "$GENERATED_LOCKED" "DENY" 404
check "/user/jane.doe" "$GENERATED_LOCKED" "DENY" 404
# A missing download is a 404 outside the app's routes.
check "/x.pdf" "$GENERATED_LOCKED" "DENY" 404
check "/downloads/archive.ZIP" "$GENERATED_LOCKED" "DENY" 404
check "/audio/missing-clip.mp3" "$GENERATED_LOCKED" "DENY" 404
# A file of the bundle's own kind is a 404 under a route too.
check "/chat/missing.js" "$GENERATED_LOCKED" "DENY" 404
# Under a route a download extension is the app's to answer: a chat route ends
# in a peer's address, and .md, .zip and .mov are internet domains.
check "/chat/report.pdf" "$GENERATED_LOCKED" "DENY" 200
check "/chat/agent/main/email/default/direct/jane%40clinic.md" "$GENERATED_LOCKED" "DENY" 200

# The two 404s differ in body, and both carry what the 200 shell carries.
# body_check <path> <expected status> SHELL|PLAIN
#   SHELL  the same document "/" serves, as text/html, with Cache-Control no-cache
#   PLAIN  "Not Found" as text/plain, and not the shell
echo "== the 404 shell is the app; a missing file is not"
shell_body="$(mktemp)"
curl -sS -H "Accept-Encoding: identity" -o "$shell_body" "${BASE}/"
body_check() {
  local path="$1" want_status="$2" want="$3"
  local body hdr code ctype cache
  body="$(mktemp)"
  hdr="$(mktemp)"
  curl -sS -H "Accept-Encoding: identity" -D "$hdr" -o "$body" --path-as-is "${BASE}${path}"
  code="$(head -1 "$hdr" | tr -d '\r' | awk '{ print $2 }')"
  ctype="$(header_of "$(cat "$hdr")" "Content-Type")"
  cache="$(header_of "$(cat "$hdr")" "Cache-Control")"
  local problem=""
  if [ "$code" != "$want_status" ]; then
    problem="status ${code:-<none>}, expected ${want_status}"
  elif [ "$want" = SHELL ]; then
    case "$ctype" in text/html*) ;; *) problem="Content-Type '${ctype}', expected text/html" ;; esac
    [ -z "$problem" ] && ! cmp -s "$body" "$shell_body" && problem="the body is not the document / serves"
    [ -z "$problem" ] && [ "$cache" != "no-cache" ] && problem="Cache-Control '${cache:-<absent>}', expected no-cache"
  else
    case "$ctype" in text/plain*) ;; *) problem="Content-Type '${ctype}', expected text/plain" ;; esac
    [ -z "$problem" ] && [ "$(cat "$body")" != "Not Found" ] && problem="body '$(head -c 80 "$body")', expected 'Not Found'"
    [ -z "$problem" ] && cmp -s "$body" "$shell_body" && problem="the body is the app shell"
  fi
  rm -f "$body" "$hdr"
  if [ -n "$problem" ]; then
    echo "FAIL ${path}: ${problem}" >&2
    fails=$((fails + 1))
    return
  fi
  echo "ok   ${path}  [${code} ${want}]"
}
body_check "/chat/main" 200 SHELL
body_check "/settings/models" 200 SHELL
body_check "/this-path-does-not-exist-xyz123" 404 SHELL
body_check "/v1/models" 404 SHELL
body_check "/x.pdf" 404 PLAIN
body_check "/chat/missing.js" 404 PLAIN
body_check "/chat/report.pdf" 200 SHELL
body_check "/chat/agent/main/email/default/direct/jane%40clinic.md" 200 SHELL
body_check "/chat/agent/main/email/default/direct/jane%40files.zip" 200 SHELL
body_check "/sidekick/main/key/agent/main/email/default/direct/jane%40studio.mov" 200 SHELL
# The raw bytes, escapes and all, which nginx decodes into $uri before the map
# reads it, and the gateway decodes the same way (classifyUiMiss).
body_check "/chat/missing%2Ejs" 404 PLAIN
body_check "/foo%2Epdf" 404 PLAIN
body_check "/chat/report%2Epdf" 200 SHELL
body_check "/admin%2Fx" 200 SHELL
body_check "/x%2Fchat" 404 SHELL
rm -f "$shell_body"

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

# The UI asset origin (ui/nginx/40-player-one-ui-asset-origin.sh). This
# container starts without PLAYER_ONE_UI_ASSET_ORIGIN, so the start script must
# have written nothing, and everything above is the image as it serves today.
# Then the on-state nginx must serve: the switch files written as the script
# writes them after a passing check (no CDN is reachable from here, and the
# check itself is the unit test's), a reload, and the shell and its policy
# read back. Image mode only: it needs to write inside the container.
if [ -n "$IMAGE" ]; then
  echo "== the UI asset origin"
  if docker exec "$NAME" sh -c 'ls /tmp/player-one-ui/*.conf' >/dev/null 2>&1; then
    echo "FAIL the start script switched an asset origin on with PLAYER_ONE_UI_ASSET_ORIGIN unset" >&2
    fails=$((fails + 1))
  fi
  ao="https://assets.example.com"
  docker exec -e AO="$ao" "$NAME" sh -c '
    set -e
    p="$(cat /etc/nginx/player-one/asset-origin/placeholder)"
    mkdir -p /tmp/player-one-ui
    sed "s|$p|$AO|g" /etc/nginx/player-one/asset-origin/index.html > /tmp/player-one-ui/index.html
    printf "on  \"/__player_one_ui/asset-origin-shell\";\n" > /tmp/player-one-ui/shell.conf
    printf "on  \" %s/assets/\";\n" "$AO" > /tmp/player-one-ui/asset-sources.conf
    nginx -t 2>&1 && nginx -s reload'
  sleep 1
  ao_body="$(curl -sS -H "Accept-Encoding: identity" "${BASE}/chat/main")"
  ao_csp="$(csp_of /chat/main)"
  case "$ao_body" in
    *"src=\"${ao}/assets/"*) echo "ok   the shell points at ${ao}" ;;
    *) echo "FAIL the shell does not point at ${ao} once switched on" >&2; fails=$((fails + 1)) ;;
  esac
  # Every script, modulepreload and stylesheet tag on the origin is pinned to this build's bytes.
  ao_tags="$(printf '%s\n' "$ao_body" | grep -oE '<(script|link[^>]*rel="(modulepreload|stylesheet)")[^>]*'"${ao}"'/assets/[^>]*>' || true)"
  ao_pinned="$(printf '%s\n' "$ao_tags" | grep -c 'integrity="sha256-' || true)"
  ao_count="$(printf '%s\n' "$ao_tags" | grep -c . || true)"
  if [ "$ao_count" -gt 0 ] && [ "$ao_pinned" = "$ao_count" ]; then
    echo "ok   all ${ao_count} script and link tags on ${ao} carry integrity"
  else
    echo "FAIL ${ao_pinned} of ${ao_count} script and link tags on ${ao} carry integrity" >&2
    fails=$((fails + 1))
  fi
  for d in script-src style-src font-src connect-src media-src; do
    case "; ${ao_csp}" in
      *"; ${d} "*"${ao}/assets/ "*) echo "ok   ${d} lists ${ao}/assets/" ;;
      *) echo "FAIL ${d} does not list ${ao}: ${ao_csp}" >&2; fails=$((fails + 1)) ;;
    esac
  done
  ao_root_code="$(curl -sS -o /dev/null -w '%{http_code}' "${BASE}/")"
  ao_root="$(curl -sS -H "Accept-Encoding: identity" "${BASE}/")"
  ao_404="$(curl -sS -o /dev/null -w '%{http_code}' "${BASE}/this-path-does-not-exist-xyz123")"
  if [ "$ao_root_code" != 200 ] || [ "$ao_root" != "$ao_body" ]; then
    echo "FAIL / is not the same shell once switched on (${ao_root_code})" >&2
    fails=$((fails + 1))
  fi
  if [ "$ao_404" != 404 ]; then
    echo "FAIL an unknown route answered ${ao_404} with the asset origin on" >&2
    fails=$((fails + 1))
  fi
  ao_file="$(mktemp)"
  printf '%s' "$ao_body" > "$ao_file"
  for h in $(inline_script_hashes "$ao_file"); do
    case "$ao_csp" in
      *"'${h}'"*) echo "ok   the on-state CSP pins ${h}" ;;
      *) echo "FAIL the on-state CSP does not pin ${h}" >&2; fails=$((fails + 1)) ;;
    esac
  done
  rm -f "$ao_file"
  # Off again: the files gone, a reload, and / is today's shell under today's policy.
  docker exec "$NAME" sh -c 'rm -f /tmp/player-one-ui/*.conf /tmp/player-one-ui/index.html && nginx -s reload'
  sleep 1
  check "/" "$GENERATED_LOCKED" "DENY" 200
fi


if [ "$fails" -gt 0 ]; then
  echo >&2
  echo "${fails} framing-header assertion(s) failed -- this image must not ship" >&2
  exit 1
fi

echo
echo "all framing-header assertions passed"
