#!/bin/sh
# Marks the served SPA shell as a self-hosted Compose install when
# PLAYER_ONE_DEPLOY=compose is set on the UI container. Runs right after
# 40-player-one-ui-asset-origin.sh in /docker-entrypoint.d/ so both features
# compose cleanly: if asset-origin already wrote /tmp/player-one-ui/index.html,
# the meta tag is inserted into that copy; otherwise the built index.html is
# copied there with the meta tag and switched on via shell.conf.
#
# Injecting a <meta> tag leaves every inline <script> untouched, so the
# build-time CSP inline-script hashes stay identical. Hosted tenants never set
# PLAYER_ONE_DEPLOY and write nothing here. Never fails container startup.
set -u

ROOT="${PLAYER_ONE_DEPLOY_TEST_ROOT:-}"
DIR="$ROOT/tmp/player-one-ui"
BUILT_HTML="$ROOT/usr/share/nginx/html/index.html"
META_TAG='<meta name="player-one-deploy" content="compose" />'
STAMP="$DIR/.deploy-mode"

log() {
  echo "player-one-deploy-mode: $*"
}

rm -f "$DIR"/tmp-deploy-* 2>/dev/null

if [ "${PLAYER_ONE_DEPLOY:-}" != "compose" ]; then
  # If an earlier run enabled deploy-mode without asset-origin, clear its shell.
  if [ -f "$STAMP" ] && [ ! -f "$DIR/asset-sources.conf" ]; then
    rm -f "$DIR/index.html" "$DIR/shell.conf" "$STAMP" 2>/dev/null
  else
    rm -f "$STAMP" 2>/dev/null
  fi
  exit 0
fi

SRC="$BUILT_HTML"
if [ -f "$DIR/index.html" ]; then
  SRC="$DIR/index.html"
fi

if [ ! -f "$SRC" ]; then
  log "index.html not found at $SRC; leaving shell unchanged"
  exit 0
fi

if ! mkdir -p "$DIR" 2>/dev/null; then
  log "cannot write $DIR; leaving shell unchanged"
  exit 0
fi

if grep -q 'name="player-one-deploy"' "$SRC" 2>/dev/null; then
  cp "$SRC" "$DIR/tmp-deploy-index.html" 2>/dev/null || {
    log "cannot stage $DIR/index.html"
    rm -f "$DIR"/tmp-deploy-* 2>/dev/null
    exit 0
  }
elif grep -q '</head>' "$SRC" 2>/dev/null; then
  if ! awk -v meta="$META_TAG" '
    !done && index($0, "</head>") > 0 {
      sub(/<\/head>/, meta "</head>")
      done = 1
    }
    { print }
  ' "$SRC" > "$DIR/tmp-deploy-index.html" 2>/dev/null; then
    log "failed to inject deploy meta tag; leaving shell unchanged"
    rm -f "$DIR"/tmp-deploy-* 2>/dev/null
    exit 0
  fi
else
  log "no </head> tag in $SRC; leaving shell unchanged"
  exit 0
fi

if ! mv "$DIR/tmp-deploy-index.html" "$DIR/index.html" 2>/dev/null \
  || ! printf 'on  "/__player_one_ui/asset-origin-shell";\n' > "$DIR/tmp-deploy-shell" 2>/dev/null \
  || ! mv "$DIR/tmp-deploy-shell" "$DIR/shell.conf" 2>/dev/null \
  || ! : > "$STAMP" 2>/dev/null; then
  rm -f "$DIR"/tmp-deploy-* 2>/dev/null
  log "cannot activate deploy shell in $DIR"
  exit 0
fi

log "marked UI shell as self-hosted compose"
exit 0
