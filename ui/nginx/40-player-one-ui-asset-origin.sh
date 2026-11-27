#!/bin/sh
# The UI asset origin for the UI image, run by the nginx image's entrypoint at
# container start (/docker-entrypoint.d/). The image's twin of what the gateway
# does in runtime/src/gateway/control-ui-asset-origin-check.ts.
#
# PLAYER_ONE_UI_ASSET_ORIGIN names an https origin, such as a CDN, holding the
# same /assets/ files. Once it answers for this build's entry script, this
# writes three files into /tmp/player-one-ui, and nothing anywhere else:
#
#   index.html          the shell with its /assets/ references on the origin,
#                       filled in from the copy the build made with a
#                       placeholder (generate-ui-nginx-policy.ts)
#   asset-sources.conf  " <origin>/assets/" for the CSP's asset directives
#   shell.conf          the internal location that serves that index.html
#
# The generated maps include the two .conf files, so with neither there every
# header and body is today's. Unset, invalid, unreachable, another build, no
# CORS, or a folder it cannot write: it leaves them out, says why in one line,
# and nginx starts as it always did. It never fails the container's start.
#
# One check, at start: a running nginx is not asked again. The gateway checks
# every five minutes; here a roll or a restart is what asks again.
set -u

ROOT="${PLAYER_ONE_UI_ASSET_ORIGIN_TEST_ROOT:-}"
BUILD="$ROOT/etc/nginx/player-one/asset-origin"
DIR="$ROOT/tmp/player-one-ui"
CHECK_ORIGIN="https://ui-asset-origin-check.invalid"

log() {
  echo "player-one-ui-asset-origin: $*"
}

# Whatever an earlier start left is gone first, so a failed check is off: the
# switch files, the shell, and any half-written file a killed start left. The
# half-written ones are named tmp-*, which the maps' include globs
# (asset-sources.conf*, shell.conf*) never match, so even one left behind
# could not switch anything on.
rm -f "$DIR/asset-sources.conf" "$DIR/shell.conf" "$DIR/index.html" "$DIR"/tmp-* "$DIR"/*.tmp 2>/dev/null

# Trimmed at the ends only, as the gateway trims it: a space inside is refused below.
origin="$(printf '%s' "${PLAYER_ONE_UI_ASSET_ORIGIN:-}" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
if [ -z "$origin" ]; then
  exit 0
fi

# An https origin alone, the rule parseUiAssetOrigin applies: a plain DNS name
# in lower case and an optional port, nothing after it. The value goes into a
# CSP header and a sed replacement, so anything else is refused, not tidied.
host_re='([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]*[a-z0-9])?'
# grep reads line by line, so a value holding a newline is refused first:
# its first line alone could pass.
if [ "$(printf '%s' "$origin" | wc -l)" -ne 0 ] \
  || ! printf '%s\n' "$origin" | grep -Eqx "https://${host_re}(:[1-9][0-9]{0,4})?"; then
  log "PLAYER_ONE_UI_ASSET_ORIGIN ignored: not an https origin alone, such as https://assets.example.com"
  exit 0
fi
port="${origin##*:}"
case "$origin" in
  https://*:*)
    if [ "$port" -gt 65535 ] || [ "$port" = 443 ]; then
      log "PLAYER_ONE_UI_ASSET_ORIGIN ignored: not an https origin alone, such as https://assets.example.com"
      exit 0
    fi
    ;;
esac

entry="$(cat "$BUILD/entry" 2>/dev/null)"
placeholder="$(cat "$BUILD/placeholder" 2>/dev/null)"
want_sha="$(cat "$BUILD/entry.sha256" 2>/dev/null)"
if [ -z "$entry" ] || [ -z "$placeholder" ] || [ -z "$want_sha" ] || [ ! -f "$BUILD/index.html" ]; then
  log "serving UI assets from this server: the image has no asset-origin build files"
  exit 0
fi
if ! mkdir -p "$DIR" 2>/dev/null; then
  log "serving UI assets from this server (${origin}): cannot write ${DIR}"
  exit 0
fi

# The entry script must answer 200 (the first answer: a redirect is another
# host's), as JavaScript, readable cross-origin, and be this build's bytes:
# its SHA-256 is the one the build recorded, which the shell's integrity
# attribute pins too.
# At most MAX_BYTES are kept, whatever the origin sends or says its length is:
# head stops reading one byte past it, which is how an oversized answer shows.
MAX_BYTES=16777216
answer="$({ wget -q -S -O - -T 5 --header "Origin: $CHECK_ORIGIN" "${origin}${entry}" | head -c $((MAX_BYTES + 1)) > "$DIR/tmp-entry"; } 2>&1)"
got_size="$(wc -c < "$DIR/tmp-entry" 2>/dev/null | tr -d ' ')"
got_sha="$(sha256sum "$DIR/tmp-entry" 2>/dev/null | awk '{ print $1 }')"
rm -f "$DIR/tmp-entry" 2>/dev/null
status="$(printf '%s\n' "$answer" | awk '/^ *HTTP\// { print $2; exit }')"
content_type="$(printf '%s\n' "$answer" | awk 'tolower($1) == "content-type:" { print tolower($2); exit }')"
allow_origin="$(printf '%s\n' "$answer" | awk 'tolower($1) == "access-control-allow-origin:" { print $2; exit }' | tr -d '\r')"
reason=""
if [ "$status" != 200 ]; then
  reason="${entry} answered ${status:-nothing}"
else
  case "$content_type" in
    *javascript*) ;;
    *) reason="${entry} is not JavaScript (content-type \"${content_type}\")" ;;
  esac
  if [ -z "$reason" ] && [ "$allow_origin" != "*" ] && [ "$allow_origin" != "$CHECK_ORIGIN" ]; then
    reason="${entry} has no Access-Control-Allow-Origin: *"
  fi
  if [ -z "$reason" ] && [ "${got_size:-0}" -gt "$MAX_BYTES" ]; then
    reason="${entry} is more than ${MAX_BYTES} bytes, more than any entry script"
  fi
  if [ -z "$reason" ] && [ "$got_sha" != "$want_sha" ]; then
    reason="${entry} differs from this build's copy"
  fi
fi
if [ -n "$reason" ]; then
  log "serving UI assets from this server (${origin}): ${reason}"
  exit 0
fi

# index.html first, the switch last, each by rename, so nginx never reads half
# of either.
# The CSP's sources are the origin's /assets/ only, as the gateway's are.
if ! sed "s|${placeholder}|${origin}|g" "$BUILD/index.html" > "$DIR/tmp-index.html" 2>/dev/null \
  || ! mv "$DIR/tmp-index.html" "$DIR/index.html" 2>/dev/null \
  || ! printf 'on  "/__player_one_ui/asset-origin-shell";\n' > "$DIR/tmp-shell" 2>/dev/null \
  || ! printf 'on  " %s/assets/";\n' "$origin" > "$DIR/tmp-asset-sources" 2>/dev/null \
  || ! mv "$DIR/tmp-shell" "$DIR/shell.conf" 2>/dev/null \
  || ! mv "$DIR/tmp-asset-sources" "$DIR/asset-sources.conf" 2>/dev/null; then
  rm -f "$DIR/asset-sources.conf" "$DIR/shell.conf" "$DIR/index.html" "$DIR"/tmp-* 2>/dev/null
  log "serving UI assets from this server (${origin}): cannot write ${DIR}"
  exit 0
fi
log "serving UI assets from ${origin} (${entry} answered)"
exit 0
