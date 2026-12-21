#!/usr/bin/env bash
# First-run smoke check for a self-hosted Arc (Player One) installation.
#
# Runs anywhere with bash and curl (and optionally docker for container status).
#
# Usage:
#   ./smoke-check.sh [BASE_URL]
#
# Environment:
#   BASE_URL             Target URL (default: http://localhost:${HTTP_PORT:-8080})
#   SMOKE_TIMEOUT_S      Seconds to wait for /health to report ready (default: 180)
#   SMOKE_UI_TIMEOUT_S   Seconds to retry GET / and UI security headers (default: 10)
#   SMOKE_CHECK_DOCKER   1 to verify compose container health if docker is present (default: 1)
#   SMOKE_CHECK_FOLD     0 to skip the Fold (memory search) checks (default: 1; Fold is part of Arc)
#   SMOKE_CHECK_VOICE    1 to also verify /voice-bot/health through Traefik (default: auto)

set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"

# Read HTTP_PORT from deploy/.env (takes precedence over a shell HTTP_PORT)
# and optional SMOKE_* flags without exporting secrets from .env.
ENV_HTTP_PORT=""
if [[ -f "$SCRIPT_DIR/.env" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    if [[ "$line" =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]]; then
      key="${BASH_REMATCH[1]}"
      val="${BASH_REMATCH[2]}"
      val="${val#\"}" ; val="${val%\"}"
      val="${val#\'}" ; val="${val%\'}"
      if [[ "$key" == "HTTP_PORT" ]]; then
        ENV_HTTP_PORT="$val"
      elif [[ "$key" == SMOKE_* && -z "${!key+x}" ]]; then
        export "$key=$val"
      fi
    fi
  done < "$SCRIPT_DIR/.env"
fi

# Variables owned by .env (secrets, service wiring, and Compose steering).
# Unset before calling `docker compose` so host shell exports never redirect
# the smoke check to another project or compose file.
COMPOSE_UNSET_VARS=(
  ARC_VERSION
  HTTP_PORT
  COMPOSE_FILE
  COMPOSE_PATH_SEPARATOR
  COMPOSE_PROJECT_NAME
  COMPOSE_PROFILES
  COMPOSE_ENV_FILES
  COMPOSE_IGNORE_ORPHANS
  PLAYER_ONE_GATEWAY_TOKEN
  PLAYER_ONE_INTERNAL_SECRET
  PLAYER_ONE_SEED_USERNAME
  PLAYER_ONE_SEED_PASSWORD
  PLAYER_ONE_PUBLIC_URL
  PLAYER_ONE_GATEWAY_URL
  PLAYER_ONE_CONTENT_URL
  PLAYER_ONE_CONTENT_HOST
  PLAYER_ONE_ROUTER_URL
  PLAYER_ONE_ROUTER_HOST
  SEARCH_INDEXER_API_KEY
  FOLD_URL
  FOLD_TOKEN
  FOLD_WORKSPACE_PREFIX
  ADMIN_BOOTSTRAP_TOKEN
  ADMIN_API_KEY
  LLM_PROVIDER_ARC_API_KEY
  GOOGLE_API_KEY
  OPENROUTER_API_KEY
  OLLAMA_URL
  INDEXING_MAX_FILE_BYTES
  INDEXING_CONCURRENCY
  CHUNK_SUMMARY_CONCURRENCY
  LLM_REQUEST_TIMEOUT_SECS
  VOICE_BOT_URL
  VOICE_BOT_PUBLIC_URL
  VOICE_BOT_LOG_LEVEL
  ANTHROPIC_API_KEY
  OPENAI_API_KEY
  TELEGRAM_BOT_TOKEN
  DISCORD_BOT_TOKEN
  SLACK_BOT_TOKEN
  SLACK_APP_TOKEN
)

run_compose() {
  (
    unset "${COMPOSE_UNSET_VARS[@]}"
    docker compose "$@"
  )
}

# Print ONLY the non-empty variable names from the fold service's environment:
# block in docker-compose.yml. Returns non-zero if the file is missing or the
# fold-scoped parse yields no names (other services such as ui are ignored).
fold_compose_env_names() {
  local compose_file="$1"
  local names=""
  if [[ -f "$compose_file" ]]; then
    names="$(awk '
      { sub(/\r$/, "") }
      /^  fold:$/ { in_fold = 1; next }
      in_fold && (/^  [a-zA-Z0-9_-]+:/ || /^[^[:space:]#]/) { exit }
      in_fold && /^    environment:$/ { in_env = 1; next }
      in_env && /^    [a-zA-Z0-9_-]+:/ { exit }
      in_env {
        if ($0 ~ /^[[:space:]]*#/ || $0 ~ /^[[:space:]]*$/) next
        if ($0 ~ /^      [A-Za-z_][A-Za-z0-9_]*:[[:space:]]*/) {
          line = $0
          sub(/^      /, "", line)
          colon = index(line, ":")
          key = substr(line, 1, colon - 1)
          val = substr(line, colon + 1)
          sub(/^[[:space:]]+/, "", val)
          if (substr(val, 1, 1) == "\"") {
            rest = substr(val, 2)
            q = index(rest, "\"")
            val = (q > 0) ? substr(rest, 1, q - 1) : val
          } else if (substr(val, 1, 1) == "\047") {
            rest = substr(val, 2)
            q = index(rest, "\047")
            val = (q > 0) ? substr(rest, 1, q - 1) : val
          } else {
            sub(/[[:space:]]+#.*$/, "", val)
            sub(/[[:space:]]+$/, "", val)
          }
          if (val != "") print key
        }
      }
    ' "$compose_file" | sort -u)"
  fi
  [[ -n "$names" ]] || return 1
  printf '%s\n' "$names"
}

# Print ONLY the variable names (never values) expected in Fold's PID 1
# environment: always the non-empty names from fold's environment: block in
# docker-compose.yml plus the entrypoint-derived admin tokens, plus
# LLM_PROVIDER_ARC_API_KEY when .env sets PLAYER_ONE_GATEWAY_TOKEN, plus any
# non-empty Fold LLM or embedding provider settings configured in .env.
# Gateway-only/excluded keys (OPENAI_API_KEY cleared in compose's fold
# environment:, ANTHROPIC_API_KEY, ANTHROPIC_OAUTH_TOKEN, ANTHROPIC_MODEL,
# GEMINI_API_KEY) stay excluded from .env expectations.
fold_expected_env_names() {
  local env_file="$1"
  local compose_file="$2"
  local compose_names
  compose_names="$(fold_compose_env_names "$compose_file")" || return 1
  {
    printf '%s\n' ADMIN_API_KEY ADMIN_BOOTSTRAP_TOKEN
    printf '%s\n' "$compose_names"
    if [[ -f "$env_file" ]]; then
      awk '
        {
          sub(/\r$/, "")
          if ($0 ~ /^[[:space:]]*$/ || $0 ~ /^[[:space:]]*#/) next
          line = $0
          sub(/^[[:space:]]*export[[:space:]]+/, "", line)
          eq = index(line, "=")
          if (eq == 0) next
          key = substr(line, 1, eq - 1)
          val = substr(line, eq + 1)
          gsub(/^[[:space:]]+|[[:space:]]+$/, "", key)
          if (key !~ /^[A-Za-z_][A-Za-z0-9_]*$/) next
          if (substr(val, 1, 1) == "\"") {
            rest = substr(val, 2)
            out = ""
            closed = 0
            for (i = 1; i <= length(rest); i++) {
              c = substr(rest, i, 1)
              if (c == "\\" && i < length(rest)) {
                out = out substr(rest, i + 1, 1)
                i++
              } else if (c == "\"") {
                closed = 1
                break
              } else {
                out = out c
              }
            }
            val = closed ? out : val
          } else if (substr(val, 1, 1) == "\047") {
            rest = substr(val, 2)
            q = index(rest, "\047")
            if (q > 0) {
              val = substr(rest, 1, q - 1)
            }
          } else {
            # Unquoted values follow Docker Compose .env rules: strip inline
            # comments (# at start of value or preceded by whitespace) and trim.
            sub(/^[[:space:]]+/, "", val)
            if (substr(val, 1, 1) == "#") {
              val = ""
            } else {
              sub(/[[:space:]]+#.*$/, "", val)
              sub(/[[:space:]]+$/, "", val)
            }
          }
          seen[key] = (val != "")
        }
        END {
          if (seen["PLAYER_ONE_GATEWAY_TOKEN"]) {
            print "LLM_PROVIDER_ARC_API_KEY"
          }
          for (k in seen) {
            if (!seen[k]) continue
            if (k ~ /^LLM_PROVIDER_/ || \
                k == "GOOGLE_API_KEY" || \
                k == "GEMINI_EMBEDDING_BASE_URL" || k == "GEMINI_EMBEDDING_MODEL" || \
                k == "OPENROUTER_API_KEY" || k == "OPENROUTER_MODEL" || \
                k == "OPENROUTER_EMBEDDING_MODEL" || k == "OPENROUTER_EMBEDDING_ENABLED" || \
                k == "OPENROUTER_LLM_ENABLED" || \
                k == "OLLAMA_URL" || k == "OLLAMA_EMBEDDING_MODEL" || \
                k == "OLLAMA_PRIORITY" || k == "OLLAMA_SEARCH_PRIORITY" || \
                k == "OPENAI_MODEL" || k == "OPENAI_EMBEDDING_MODEL" || \
                k == "OPENAI_COMPAT_API_KEY" || k == "OPENAI_COMPAT_BASE_URL" || \
                k == "OPENAI_COMPAT_EXTRA_HEADERS" || k == "OPENAI_COMPAT_MODEL" || \
                k == "OPENAI_COMPAT_PRIORITY") {
              print k
            }
          }
        }
      ' "$env_file"
    fi
  } | sort -u
}

EFFECTIVE_HTTP_PORT="${ENV_HTTP_PORT:-${HTTP_PORT:-8080}}"
BASE_URL="${1:-${BASE_URL:-http://localhost:${EFFECTIVE_HTTP_PORT}}}"
BASE_URL="${BASE_URL%/}"
TIMEOUT_S="${SMOKE_TIMEOUT_S:-180}"
CHECK_DOCKER="${SMOKE_CHECK_DOCKER:-1}"

PASS=0
FAIL=0
WARN=0

ok() {
  PASS=$((PASS + 1))
  printf '[PASS] %s\n' "$1"
}

fail() {
  FAIL=$((FAIL + 1))
  printf '[FAIL] %s\n' "$1" >&2
}

# A warning names something to fix but does not fail the check.
warn() {
  WARN=$((WARN + 1))
  printf '[WARN] %s\n' "$1" >&2
}

# The key placeholder is named in words, never as NAME=<value>: log redactors eat that shape.
MSG_FOLD_NO_EMBEDDING='Fold has no embedding provider, so Arc'"'"'s memory search can'"'"'t work. Put your key in .env as GOOGLE_API_KEY (a free key: https://aistudio.google.com/apikey), or set OPENROUTER_API_KEY or OLLAMA_URL instead, then run: docker compose up -d'
MSG_FOLD_EMBEDDING_ERRORS='Fold'"'"'s embedding provider has reported errors, so memory search may not work. Check the key or Ollama URL in .env, then run: docker compose up -d'
MSG_FOLD_PROVIDERS_UNREADABLE='Could not read Fold'"'"'s embedding providers (GET /providers/embedding).'
MSG_FOLD_WAITING_AI_ACCOUNT='Waiting for an AI account. Indexing starts by itself within a minute of connecting one.'
# The fold entrypoint prints this marker when it refuses a mount wider than workspaces.
FOLD_REFUSED_MARK='FATAL: Fold will not start: this Docker is too old'
MSG_FOLD_REFUSED='Fold refused to start: this Docker is too old to limit Fold to your workspaces (it would see your keys). Update to Docker Engine 26.0 and Docker Compose 2.26 or later, then run docker compose up -d --force-recreate fold. Arc itself is running; only Fold memory search is off.'

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || { echo "FATAL: missing required command: $1" >&2; exit 2; }
}

require_cmd curl

echo "Arc self-host smoke check -> $BASE_URL (timeout ${TIMEOUT_S}s)"

# 1. Wait for /health through Traefik to return 200 with JSON body.
deadline=$((SECONDS + TIMEOUT_S))
health_code="000"
health_body=""
while :; do
  tmp_body="$(mktemp)"
  health_code="$(curl -sS --max-time 5 -o "$tmp_body" -w '%{http_code}' "$BASE_URL/health" 2>/dev/null || echo 000)"
  health_body="$(cat "$tmp_body" 2>/dev/null || true)"
  rm -f "$tmp_body"
  if [[ "$health_code" == "200" ]]; then
    break
  fi
  if (( SECONDS >= deadline )); then
    break
  fi
  sleep 2
done

if [[ "$health_code" == "200" ]]; then
  ok "GET /health returned HTTP 200 ($health_body)"
else
  fail "GET /health returned HTTP $health_code after ${TIMEOUT_S}s (body: ${health_body:-<empty>})"
fi

# 2. Check the Web UI index page + core security headers.
#    A restored stack's UI route can register late in Traefik, so retry within
#    a bounded window (default 10 s, every 1 s) before failing.
UI_TIMEOUT_S="${SMOKE_UI_TIMEOUT_S:-10}"
ui_headers="$(mktemp)"
ui_body="$(mktemp)"
trap 'rm -f "$ui_headers" "$ui_body"' EXIT
ui_deadline=$((SECONDS + UI_TIMEOUT_S))
ui_code="000"
ui_html_ok=0
ui_headers_ok=0
while :; do
  : > "$ui_headers"
  : > "$ui_body"
  ui_remaining=$((ui_deadline - SECONDS))
  if (( ui_remaining < 1 )); then
    ui_remaining=1
  elif (( ui_remaining > 5 )); then
    ui_remaining=5
  fi
  ui_code="$(curl -sS --max-time "$ui_remaining" -D "$ui_headers" -o "$ui_body" -w '%{http_code}' "$BASE_URL/" 2>/dev/null || echo 000)"
  ui_html_ok=0
  ui_headers_ok=0
  if [[ "$ui_code" == "200" ]] && grep -q '<div id="root"' "$ui_body"; then
    ui_html_ok=1
  fi
  if grep -qi '^content-security-policy:' "$ui_headers" && grep -qi '^x-content-type-options:.*nosniff' "$ui_headers"; then
    ui_headers_ok=1
  fi
  if (( ui_html_ok == 1 && ui_headers_ok == 1 )); then
    break
  fi
  if (( SECONDS >= ui_deadline )); then
    break
  fi
  sleep 1
done

if (( ui_html_ok == 1 )); then
  ok "GET / served Web UI HTML (HTTP 200)"
else
  fail "GET / did not serve expected Web UI HTML (HTTP $ui_code)"
fi

if (( ui_headers_ok == 1 )); then
  ok "Web UI sends Content-Security-Policy and X-Content-Type-Options: nosniff"
else
  fail "Web UI missing expected security headers (CSP / X-Content-Type-Options)"
fi

# 3. Verify gateway-owned paths are routed to the runtime, not swallowed by the UI SPA.
#    An unauthenticated POST to /mcp or GET to /api/auth/session must return a
#    non-HTML response (never the SPA index page).
for route in "/api/auth/status" "/mcp"; do
  route_ct="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code} %{content_type}' "$BASE_URL$route" 2>/dev/null || echo '000 ')"
  route_code="${route_ct%% *}"
  route_mime="${route_ct#* }"
  if [[ "$route_code" != "000" && "$route_mime" != text/html* ]]; then
    ok "Route $route reached gateway (HTTP $route_code, content-type: ${route_mime:-<none>})"
  else
    fail "Route $route appears unrouted or returned HTML (HTTP $route_code, content-type: ${route_mime:-<none>})"
  fi
done

# 4. Verify Traefik's insecure dashboard is not exposed on port 8081 by default.
if curl -sS --max-time 2 "http://127.0.0.1:8081/api/rawdata" >/dev/null 2>&1; then
  fail "Traefik insecure dashboard appears reachable on 127.0.0.1:8081"
else
  ok "Traefik insecure dashboard is not exposed on 8081"
fi

# 5. Optional Docker Compose container checks when running beside docker-compose.yml.
if [[ "$CHECK_DOCKER" == "1" ]] && command -v docker >/dev/null 2>&1 && [[ -f "$SCRIPT_DIR/docker-compose.yml" ]]; then
  if run_compose -f "$SCRIPT_DIR/docker-compose.yml" ps --services --status running >/dev/null 2>&1; then
    running_services="$(run_compose -f "$SCRIPT_DIR/docker-compose.yml" ps --services --status running 2>/dev/null || true)"
    for svc in traefik ui gateway search-indexer; do
      if grep -qx "$svc" <<<"$running_services"; then
        ok "Compose service '$svc' is running"
      else
        fail "Compose service '$svc' is not running"
      fi
    done

    # Check optional voice-bot profile when running or requested.
    if [[ "${SMOKE_CHECK_VOICE:-auto}" == "1" ]] || grep -qx "voice-bot" <<<"$running_services"; then
      vb_code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$BASE_URL/voice-bot/health" 2>/dev/null || echo 000)"
      if [[ "$vb_code" == "200" ]]; then
        ok "Voice bot reachable through proxy at /voice-bot/health (HTTP 200)"
      else
        fail "Voice bot /voice-bot/health returned HTTP $vb_code"
      fi
    fi

    # Fold is part of Arc. Without an embedding provider, or when Docker is too old
    # to limit Fold to workspaces, it is held on purpose (see docker-compose.yml),
    # so say that plainly rather than wait for /health.
    if [[ "${SMOKE_CHECK_FOLD:-1}" != "0" ]]; then
      fold_compose=(run_compose -f "$SCRIPT_DIR/docker-compose.yml")
      # Read only this container start's logs: an older start's refusal must not count.
      fold_log_args=(logs --no-color --no-log-prefix --tail 200)
      fold_cid="$("${fold_compose[@]}" ps -a -q fold 2>/dev/null | head -n 1 || true)"
      if [[ -n "$fold_cid" ]]; then
        fold_started_at="$(docker inspect -f '{{.State.StartedAt}}' "$fold_cid" 2>/dev/null || true)"
        if [[ -n "$fold_started_at" && "$fold_started_at" != 0001-01-01* ]]; then
          fold_log_args+=(--since "$fold_started_at")
        fi
      fi
      fold_logs_refused() {
        local fold_logs
        fold_logs="$("${fold_compose[@]}" "${fold_log_args[@]}" fold 2>/dev/null || true)"
        # Only a line that starts with the marker counts, never a quote of it.
        [[ $'\n'"$fold_logs" == *$'\n'"$FOLD_REFUSED_MARK"* ]]
      }
      # shellcheck disable=SC2016  # the provider test is expanded by the container's shell
      if fold_logs_refused; then
        fail "$MSG_FOLD_REFUSED"
      elif ! grep -qx "fold" <<<"$running_services"; then
        fail "Compose service 'fold' is not running"
      # Only the exit status leaves the container: no key is printed.
      elif ! "${fold_compose[@]}" exec -T fold sh -c '[ -n "${GOOGLE_API_KEY:-}${OPENROUTER_API_KEY:-}${OLLAMA_URL:-}" ]' >/dev/null 2>&1; then # secret-scan-ok: variable names only
        fail "$MSG_FOLD_NO_EMBEDDING"
      else
        # `docker compose up` returns as soon as the fold container starts, before
        # Fold listens, so wait for it like the gateway, with its own SMOKE_TIMEOUT_S.
        fold_started=$SECONDS
        fold_deadline=$((SECONDS + TIMEOUT_S))
        fold_healthy=0
        fold_refused=0
        while :; do
          if "${fold_compose[@]}" exec -T fold curl -sf http://127.0.0.1:3030/health >/dev/null 2>&1; then
            fold_healthy=1
            break
          fi
          # A Fold that refused its mount never answers: say so at once rather than wait.
          if fold_logs_refused; then
            fold_refused=1
            break
          fi
          if (( SECONDS >= fold_deadline )); then
            break
          fi
          sleep 2
        done
        fold_waited=$((SECONDS - fold_started))
        if (( fold_healthy == 1 )); then
          ok "Fold container /health returned 200 (after ${fold_waited}s)"
          # The admin token stays inside the container: .env's FOLD_TOKEN, or the
          # one the gateway made on the fold-secret volume. curl reads the header
          # from stdin (-K -), so the token is never on a command line that host
          # `ps` would show.
          # shellcheck disable=SC2016  # expanded by the container's shell
          providers_body="$("${fold_compose[@]}" exec -T fold sh -c 'tok="${ADMIN_API_KEY:-}"; [ -n "$tok" ] || tok="${FOLD_TOKEN:-}"; [ -n "$tok" ] || tok="$(cat /run/fold-secret/token 2>/dev/null)"; printf "header = \"Authorization: Bearer %s\"\n" "$tok" | curl -s --max-time 10 -K - http://127.0.0.1:3030/providers/embedding' 2>/dev/null || true)"
          fold_has_embedding=0
          if [[ "$providers_body" != \[* ]]; then
            fail "$MSG_FOLD_PROVIDERS_UNREADABLE"
          elif ! grep -Eq '"enabled"[[:space:]]*:[[:space:]]*true' <<<"$providers_body"; then
            fail "$MSG_FOLD_NO_EMBEDDING"
          elif grep -q '"last_error":"' <<<"$providers_body"; then
            fold_has_embedding=1
            ok "Fold has an embedding provider"
            warn "$MSG_FOLD_EMBEDDING_ERRORS"
          else
            fold_has_embedding=1
            ok "Fold has an embedding provider"
          fi
          # Verify that Compose-set Fold wiring and every Fold provider setting
          # configured in .env actually reached Fold's PID 1 environment after the
          # allowlisted start. Compare variable names only: values never leave the
          # container or reach logs.
          expected_fold_env_names=""
          if ! expected_fold_env_names="$(fold_expected_env_names "$SCRIPT_DIR/.env" "$SCRIPT_DIR/docker-compose.yml")"; then
            fail "Could not read expected Fold environment names from $SCRIPT_DIR/docker-compose.yml"
          else
            fold_pid1_env_names="$("${fold_compose[@]}" exec -T fold sh -c 'tr "\n\0" " \n" < /proc/1/environ 2>/dev/null | grep -E "^[A-Za-z_][A-Za-z0-9_]*=" | cut -d= -f1 | sort -u' 2>/dev/null || true)"
            if [[ -z "$fold_pid1_env_names" ]]; then
              fail "Could not read Fold process environment names (/proc/1/environ) to verify required settings reached Fold"
            else
              missing_fold_env_names=()
              while IFS= read -r expected_name; do
                [[ -z "$expected_name" ]] && continue
                if ! grep -qxF "$expected_name" <<<"$fold_pid1_env_names"; then
                  missing_fold_env_names+=("$expected_name")
                fi
              done <<<"$expected_fold_env_names"
              if (( ${#missing_fold_env_names[@]} > 0 )); then
                fail "Fold process environment is missing expected setting(s): ${missing_fold_env_names[*]}"
              else
                ok "Fold process environment received all expected Fold and provider settings"
              fi
            fi
          fi
          if (( fold_has_embedding == 1 )); then
            # Ask the gateway's own models.list RPC (as uid node, using PLAYER_ONE_GATEWAY_TOKEN
            # from the container environment, never on a command line) whether any chat model
            # provider is connected. If unreachable or unreadable, print nothing extra.
            models_state="$("${fold_compose[@]}" exec -T -u node gateway sh -c 'PLAYER_ONE_NO_RESPAWN=1 node /app/1p.mjs gateway call models.list --json --timeout 10000 2>/dev/null | node -e "const d = JSON.parse(require(\"fs\").readFileSync(0, \"utf8\")); if (!Array.isArray(d.models)) process.exit(2); process.stdout.write(d.models.some((m) => m && m.connected === true && m.chatCapable !== false) ? \"connected\" : \"none\");"' 2>/dev/null || true)"
            if [[ "$models_state" == "none" ]]; then
              warn "$MSG_FOLD_WAITING_AI_ACCOUNT"
            fi
          fi
        elif (( fold_refused == 1 )); then
          fail "$MSG_FOLD_REFUSED"
        else
          fail "Fold container /health check failed after waiting ${fold_waited}s"
        fi
      fi
    fi
  fi
fi

echo
if (( WARN > 0 )); then
  echo "Summary: $PASS passed, $FAIL failed, $WARN warning(s)"
else
  echo "Summary: $PASS passed, $FAIL failed"
fi
if (( FAIL > 0 )); then
  exit 1
fi
echo "Arc is up at $BASE_URL"
