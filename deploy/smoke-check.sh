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
#   SMOKE_CHECK_DOCKER     1 to verify compose container and Fold health; warns if Docker is unreachable (default: 1)
#   SMOKE_CHECK_FOLD       0 to skip the Fold (memory search) checks (default: 1; Fold is part of Arc)
#   SMOKE_CHECK_VOICE      1 to also verify /voice-bot/health through Traefik (default: auto)
#   SMOKE_USE_SUDO_DOCKER  1 to run docker commands through sudo -n (set by install.sh when it used sudo)

set -euo pipefail

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"

# Parse one value from a KEY=VALUE .env line the way Docker Compose (compose-go) does:
# a quoted value ends at its closing quote; an unquoted value ends at whitespace + '#'.
parse_env_value() {
  local val="$1"
  local val_trimmed="${val#"${val%%[![:space:]]*}"}"
  if [[ "$val_trimmed" == \'* ]]; then
    local rest="${val_trimmed:1}"
    if [[ "$rest" == *\'* ]]; then
      printf '%s' "${rest%%\'*}"
      return 0
    fi
    printf '%s' "$val_trimmed"
    return 0
  elif [[ "$val_trimmed" == \"* ]]; then
    local out="" ch next i=1 len=${#val_trimmed} closed=0
    while (( i < len )); do
      ch="${val_trimmed:i:1}"
      if [[ "$ch" == "\\" && $((i + 1)) -lt len ]]; then
        next="${val_trimmed:i+1:1}"
        case "$next" in
          '"'|'$'|"\\") out+="$next" ;;
          *) out+="\\$next" ;;
        esac
        i=$((i + 2))
      elif [[ "$ch" == '"' ]]; then
        closed=1
        break
      else
        out+="$ch"
        i=$((i + 1))
      fi
    done
    if (( closed == 1 )); then
      printf '%s' "$out"
      return 0
    fi
    printf '%s' "$val_trimmed"
    return 0
  else
    if [[ "$val_trimmed" == \#* ]]; then
      printf ''
      return 0
    fi
    val="${val_trimmed%%[[:space:]]#*}"
    val="${val%"${val##*[![:space:]]}"}"
    printf '%s' "$val"
    return 0
  fi
}

read_env_value() {
  local file="$1"
  local target_key="$2"
  local line trimmed_line key val last_val="" found=0
  [[ -f "$file" ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    trimmed_line="${line#"${line%%[![:space:]]*}"}"
    case "$trimmed_line" in
      ''|\#*) continue ;;
    esac
    if [[ "$trimmed_line" == *=* ]]; then
      key="${trimmed_line%%=*}"
      val="${trimmed_line#*=}"
      if [[ "$key" =~ ^export[[:space:]]+(.+)$ ]]; then
        key="${BASH_REMATCH[1]}"
      fi
      key="${key#"${key%%[![:space:]]*}"}"
      key="${key%"${key##*[![:space:]]}"}"
      if [[ "$key" == "$target_key" ]]; then
        last_val="$(parse_env_value "$val")"
        found=1
      fi
    fi
  done < "$file"
  if (( found == 1 )); then
    printf '%s' "$last_val"
    return 0
  fi
  return 1
}

# Warn (without failing) if shell COMPOSE_* steering exports differ from .env:
# this script strips them before calling docker compose, but a manual
# `docker compose` the user runs in the same shell would inherit them.
warn_shell_compose_vars() {
  local env_file="$1"
  local var shell_val env_val env_has
  for var in COMPOSE_PROFILES COMPOSE_PROJECT_NAME COMPOSE_FILE; do
    if [[ -z "${!var+x}" ]]; then
      continue
    fi
    shell_val="${!var}"
    env_has=0
    env_val=""
    if [[ -f "$env_file" ]] && env_val="$(read_env_value "$env_file" "$var")"; then
      env_has=1
    fi
    if (( env_has == 0 )); then
      [[ -n "$shell_val" ]] || continue
    elif [[ "$shell_val" == "$env_val" ]]; then
      continue
    fi
    # shellcheck disable=SC2016  # backticks are literal text
    printf 'Note: %s is set in your shell; this script ignores it, but a plain `docker compose` you run yourself in this shell would use it. Run `unset %s` first.\n' "$var" "$var" >&2
  done
}

# Read HTTP_PORT from deploy/.env (takes precedence over a shell HTTP_PORT)
# and optional SMOKE_* flags without exporting secrets from .env.
ENV_HTTP_PORT=""
if [[ -f "$SCRIPT_DIR/.env" ]]; then
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    trimmed_line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$trimmed_line" || "$trimmed_line" == \#* ]] && continue
    if [[ "$trimmed_line" == *=* ]]; then
      key="${trimmed_line%%=*}"
      val="${trimmed_line#*=}"
      if [[ "$key" =~ ^export[[:space:]]+(.+)$ ]]; then
        key="${BASH_REMATCH[1]}"
      fi
      key="${key#"${key%%[![:space:]]*}"}"
      key="${key%"${key##*[![:space:]]}"}"
      if [[ "$key" == "HTTP_PORT" ]]; then
        ENV_HTTP_PORT="$(parse_env_value "$val")"
      elif [[ "$key" =~ ^SMOKE_[A-Za-z0-9_]*$ && "$key" != "SMOKE_USE_SUDO_DOCKER" && -z "${!key+x}" ]]; then
        export "$key=$(parse_env_value "$val")"
      fi
    fi
  done < "$SCRIPT_DIR/.env"
fi

warn_shell_compose_vars "$SCRIPT_DIR/.env"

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

USE_SUDO_DOCKER="${SMOKE_USE_SUDO_DOCKER:-0}"

run_docker() {
  if [[ "$USE_SUDO_DOCKER" == "1" ]]; then
    sudo -n docker "$@"
  else
    docker "$@"
  fi
}

run_compose() {
  (
    unset "${COMPOSE_UNSET_VARS[@]}"
    run_docker compose "$@"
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
SMOKE_HOST="localhost"
[[ "${ARC_IN_CONTAINER:-0}" == "1" ]] && SMOKE_HOST="host.docker.internal"
BASE_URL="${1:-${BASE_URL:-http://${SMOKE_HOST}:${EFFECTIVE_HTTP_PORT}}}"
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

# Parse GET /health/ready's "embeddings" row from checks[].
# Prints "<status>\t<message>" (or empty if absent / older Fold / non-JSON).
# POSIX/mawk-compatible.
parse_fold_ready_embeddings() {
  local body="$1"
  [[ -n "$body" ]] || return 0
  # shellcheck disable=SC2016  # awk program
  printf '%s\n' "$body" | awk '
function scan_str(s, pos, n,   i, ch, esc) {
  esc = 0
  for (i = pos + 1; i <= n; i++) {
    ch = substr(s, i, 1)
    if (esc) { esc = 0; continue }
    if (ch == "\\") { esc = 1; continue }
    if (ch == "\"") return i
  }
  return 0
}
function top_val(s, k,   n, i, ch, b, a, ke, key, vs, ve, bd, ad, q, esc) {
  n = length(s)
  b = 0; a = 0
  for (i = 1; i <= n; i++) {
    ch = substr(s, i, 1)
    if (ch == "\"") {
      ke = scan_str(s, i, n)
      if (ke == 0) return ""
      if (b == 1 && a == 0) {
        key = substr(s, i + 1, ke - i - 1)
        vs = ke + 1
        while (vs <= n && substr(s, vs, 1) ~ /[ \t\r\n]/) vs++
        if (substr(s, vs, 1) == ":") {
          vs++
          while (vs <= n && substr(s, vs, 1) ~ /[ \t\r\n]/) vs++
          if (key == k) {
            ch = substr(s, vs, 1)
            if (ch == "{" || ch == "[") {
              bd = 0; ad = 0; q = 0; esc = 0
              for (ve = vs; ve <= n; ve++) {
                ch = substr(s, ve, 1)
                if (q) {
                  if (esc) { esc = 0; continue }
                  if (ch == "\\") { esc = 1; continue }
                  if (ch == "\"") q = 0
                  continue
                }
                if (ch == "\"") q = 1
                else if (ch == "{") bd++
                else if (ch == "}") { bd--; if (bd == 0 && ad == 0) return substr(s, vs, ve - vs + 1) }
                else if (ch == "[") ad++
                else if (ch == "]") { ad--; if (bd == 0 && ad == 0) return substr(s, vs, ve - vs + 1) }
              }
              return ""
            } else if (ch == "\"") {
              ve = scan_str(s, vs, n)
              if (ve == 0) return ""
              return substr(s, vs, ve - vs + 1)
            } else {
              for (ve = vs; ve <= n; ve++) {
                ch = substr(s, ve, 1)
                if (ch ~ /[],}[ \t\r\n]/) break
              }
              return substr(s, vs, ve - vs)
            }
          }
          i = vs - 1
          continue
        }
      }
      i = ke
    } else if (ch == "{") b++
    else if (ch == "}") b--
    else if (ch == "[") a++
    else if (ch == "]") a--
  }
  return ""
}
function unquote(v,   n, i, ch, nx, hex, out) {
  n = length(v)
  if (n < 2 || substr(v, 1, 1) != "\"" || substr(v, n, 1) != "\"") return ""
  out = ""
  for (i = 2; i < n; i++) {
    ch = substr(v, i, 1)
    if (ch == "\\" && i + 1 < n) {
      i++
      nx = substr(v, i, 1)
      if (nx == "\"" || nx == "\\" || nx == "/") out = out nx
      else if (nx == "t" || nx == "r" || nx == "n") out = out " "
      else if (nx == "b" || nx == "f") continue
      else if (nx == "u" && i + 4 < n) {
        hex = substr(v, i + 1, 4)
        if (hex ~ /^[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]$/) {
          i += 4
          if (hex ~ /^00[01][0-9a-fA-F]$/ || hex ~ /^007[fF]$/) continue
          out = out "\\u" hex
        } else {
          out = out "\\u"
        }
      }
      else out = out "\\" nx
    } else {
      out = out ch
    }
  }
  return out
}
{ s = s $0 "\n" }
END {
  arr = top_val(s, "checks")
  if (substr(arr, 1, 1) != "[") exit 0
  n = length(arr); q = 0; esc = 0; d = 0; start = 0
  for (i = 1; i <= n; i++) {
    ch = substr(arr, i, 1)
    if (q) {
      if (esc) { esc = 0; continue }
      if (ch == "\\") { esc = 1; continue }
      if (ch == "\"") q = 0
      continue
    }
    if (ch == "\"") { q = 1; continue }
    if (ch == "{") {
      if (d == 0) start = i
      d++
    } else if (ch == "}") {
      d--
      if (d == 0 && start > 0) {
        it = substr(arr, start, i - start + 1)
        if (unquote(top_val(it, "name")) == "embeddings") {
          st = unquote(top_val(it, "status"))
          msg = unquote(top_val(it, "message"))
          gsub(/[\t\r\n]+/, " ", msg)
          sub(/^[ ]+/, "", msg)
          sub(/[ ]+$/, "", msg)
          if (st != "") printf "%s\t%s\n", st, msg
          exit 0
        }
        start = 0
      }
    }
  }
}'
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
compose_ps_out=""
compose_ps_err=""
trap 'rm -f "$ui_headers" "$ui_body" "${compose_ps_out:-}" "${compose_ps_err:-}"' EXIT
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
DASH_HOST="127.0.0.1"
[[ "${ARC_IN_CONTAINER:-0}" == "1" ]] && DASH_HOST="host.docker.internal"
if curl -sS --max-time 2 "http://${DASH_HOST}:8081/api/rawdata" >/dev/null 2>&1; then
  fail "Traefik insecure dashboard appears reachable on ${DASH_HOST}:8081"
else
  ok "Traefik insecure dashboard is not exposed on 8081"
fi

DOCKER_UNCHECKED_COUNT=0

warn_unchecked_docker() {
  local reason="$1"
  local how="$2"
  local -a checks=(
    "Compose service 'traefik' is running"
    "Compose service 'ui' is running"
    "Compose service 'gateway' is running"
    "Compose service 'search-indexer' is running"
  )
  if [[ "${SMOKE_CHECK_FOLD:-1}" != "0" ]]; then
    checks+=(
      "Compose service 'fold' is running and Fold /health returns 200"
      "Fold has an embedding provider"
      "Fold process environment received all expected Fold and provider settings"
    )
  fi
  local item
  for item in "${checks[@]}"; do
    DOCKER_UNCHECKED_COUNT=$((DOCKER_UNCHECKED_COUNT + 1))
    warn "Not checked: ${item} (${reason}; to check: ${how})"
  done
}

# Classify a failed `docker compose ps` stderr capture into a plain reason and
# how the person can run the container and memory-search checks.
diagnose_docker_unreachable() {
  local err_file="$1"
  local raw_err err_lc first_line
  raw_err="$(cat "$err_file" 2>/dev/null || true)"
  err_lc="$(printf '%s' "$raw_err" | tr '[:upper:]' '[:lower:]')"
  first_line="$(printf '%s\n' "$raw_err" | awk 'NF { print; exit }' | LC_ALL=C tr -d '[:cntrl:]')"
  first_line="${first_line:0:180}"

  if [[ "$err_lc" == *"password is required"* || "$err_lc" == *"a terminal is required to read the password"* || "$err_lc" == *"no tty present"* ]]; then
    DOCKER_SKIP_REASON="sudo needs a password to reach Docker"
    DOCKER_SKIP_HOW="log out and back in if you were just added to the docker group, or run: sudo ./smoke-check.sh"
  elif [[ "$err_lc" == *"permission denied"* || "$err_lc" == *"eacces"* ]]; then
    DOCKER_SKIP_REASON="cannot reach Docker: permission denied"
    if [[ "$USE_SUDO_DOCKER" == "1" ]]; then
      DOCKER_SKIP_HOW="verify sudo can reach Docker (sudo docker info), then re-run: sudo ./smoke-check.sh"
    else
      DOCKER_SKIP_HOW="log out and back in if you were just added to the docker group, or run: sudo ./smoke-check.sh"
    fi
  elif [[ "$err_lc" == *"'compose' is not a docker command"* || "$err_lc" == *"is not a docker command"* ]]; then
    DOCKER_SKIP_REASON="Docker Compose v2 plugin is not available"
    DOCKER_SKIP_HOW="install the Docker Compose v2 plugin, then re-run ./smoke-check.sh"
  elif [[ "$err_lc" == *"cannot connect to the docker daemon"* || "$err_lc" == *"is the docker daemon running"* || "$err_lc" == *"error during connect"* || "$err_lc" == *"failed to connect to the docker api"* ]]; then
    DOCKER_SKIP_REASON="cannot connect to the Docker daemon"
    if [[ "$USE_SUDO_DOCKER" == "1" ]]; then
      DOCKER_SKIP_HOW="start Docker (or run colima start on macOS), then re-run: sudo ./smoke-check.sh"
    else
      DOCKER_SKIP_HOW="start Docker (or run colima start on macOS), or if Docker needs sudo, log out and back in or run: sudo ./smoke-check.sh"
    fi
  else
    if [[ -n "$first_line" ]]; then
      DOCKER_SKIP_REASON="could not reach Docker Compose: ${first_line}"
    else
      DOCKER_SKIP_REASON="could not reach Docker Compose"
    fi
    if [[ "$USE_SUDO_DOCKER" == "1" ]]; then
      DOCKER_SKIP_HOW="check sudo docker compose ps in $SCRIPT_DIR, then re-run: sudo ./smoke-check.sh"
    else
      DOCKER_SKIP_HOW="log out and back in if you were just added to the docker group, or run: sudo ./smoke-check.sh"
    fi
  fi
}

# 5. Docker Compose container and Fold (memory search) checks.
voice_checked=0
if [[ "$CHECK_DOCKER" == "1" ]]; then
  if ! command -v docker >/dev/null 2>&1; then
    warn_unchecked_docker \
      "docker command not found" \
      "run ./smoke-check.sh from your Arc install folder on the host running Docker"
  elif [[ "$USE_SUDO_DOCKER" == "1" ]] && ! command -v sudo >/dev/null 2>&1; then
    warn_unchecked_docker \
      "sudo command not found" \
      "run ./smoke-check.sh as root or as a user in the docker group"
  elif [[ ! -f "$SCRIPT_DIR/docker-compose.yml" ]]; then
    warn_unchecked_docker \
      "docker-compose.yml not found in $SCRIPT_DIR" \
      "run ./smoke-check.sh from your Arc install folder (where docker-compose.yml is)"
  else
    compose_ps_out="$(mktemp)"
    compose_ps_err="$(mktemp)"
    if run_compose -f "$SCRIPT_DIR/docker-compose.yml" ps --services --status running >"$compose_ps_out" 2>"$compose_ps_err"; then
      running_services="$(cat "$compose_ps_out")"
      for svc in traefik ui gateway search-indexer; do
        if grep -qx "$svc" <<<"$running_services"; then
          ok "Compose service '$svc' is running"
        else
          fail "Compose service '$svc' is not running"
        fi
      done

      # Check optional voice-bot profile when running or requested.
      if [[ "${SMOKE_CHECK_VOICE:-auto}" == "1" ]] || grep -qx "voice-bot" <<<"$running_services"; then
        voice_checked=1
        vb_code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$BASE_URL/voice-bot/health" 2>/dev/null || echo 000)"
        if [[ "$vb_code" == "200" ]]; then
          ok "Voice bot reachable through proxy at /voice-bot/health (HTTP 200)"
        else
          fail "Voice bot /voice-bot/health returned HTTP $vb_code"
        fi
      fi

      # Warn when an existing voice-bot container is stopped or not on ARC_VERSION.
      vb_custom_img="${PLAYER_ONE_VOICE_BOT_IMAGE:-$(read_env_value "$SCRIPT_DIR/.env" "PLAYER_ONE_VOICE_BOT_IMAGE" 2>/dev/null || true)}"
      vb_cid=""
      [[ -n "$vb_custom_img" ]] || vb_cid="$(run_compose -f "$SCRIPT_DIR/docker-compose.yml" --profile voice-bot ps -a -q voice-bot 2>/dev/null | head -n 1 || true)"
      if [[ -n "$vb_cid" ]]; then
        vb_info="$(run_docker inspect -f '{{.State.Status}} {{.Config.Image}}' "$vb_cid" 2>/dev/null || true)"
        read -r vb_status vb_image <<< "$vb_info"
        vb_img="${vb_image%%@*}"
        arc_ver="$(read_env_value "$SCRIPT_DIR/.env" "ARC_VERSION" 2>/dev/null || true)"
        arc_ver="${arc_ver#v}"
        vb_fix="Run 'docker compose --profile voice-bot pull voice-bot' then 'docker compose --profile voice-bot up -d voice-bot'."
        if [[ -n "$vb_status" && "$vb_status" != "running" ]]; then
          warn "Voice bot container is ${vb_status}. ${vb_fix}"
        elif [[ -n "$vb_status" && -n "$arc_ver" && "$vb_img" != *:"$arc_ver" && "$vb_img" != *:v"$arc_ver" ]]; then
          warn "Voice bot runs ${vb_image:-unknown} instead of ARC_VERSION (${arc_ver}). ${vb_fix}"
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
          fold_started_at="$(run_docker inspect -f '{{.State.StartedAt}}' "$fold_cid" 2>/dev/null || true)"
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
              # Fold 0.6.3+ reports cached embedding probe state in /health/ready's
              # embeddings row: "degraded" (with message) or "unknown" (probe in flight).
              fold_ready_timeout_s="${SMOKE_FOLD_READY_TIMEOUT_S:-15}"
              fold_ready_poll_s="${SMOKE_FOLD_READY_POLL_S:-2}"
              fold_ready_deadline=$((SECONDS + fold_ready_timeout_s))
              fold_embed_status=""
              fold_embed_msg=""
              while :; do
                fold_ready_remaining=$((fold_ready_deadline - SECONDS))
                if (( fold_ready_remaining <= 0 )); then
                  break
                fi
                fold_ready_curl_max="$fold_ready_remaining"
                if (( fold_ready_curl_max > 10 )); then
                  fold_ready_curl_max=10
                fi
                ready_body="$("${fold_compose[@]}" exec -T fold curl -s --max-time "$fold_ready_curl_max" http://127.0.0.1:3030/health/ready 2>/dev/null || true)"
                fold_embed_parsed="$(parse_fold_ready_embeddings "$ready_body")"
                fold_embed_status="${fold_embed_parsed%%$'\t'*}"
                fold_embed_msg=""
                if [[ "$fold_embed_parsed" == *$'\t'* ]]; then
                  fold_embed_msg="${fold_embed_parsed#*$'\t'}"
                fi
                if [[ "$fold_embed_status" != "unknown" ]]; then
                  break
                fi
                fold_ready_remaining=$((fold_ready_deadline - SECONDS))
                if (( fold_ready_remaining <= 0 )); then
                  break
                fi
                fold_ready_sleep="$fold_ready_poll_s"
                if (( fold_ready_sleep > fold_ready_remaining )); then
                  fold_ready_sleep="$fold_ready_remaining"
                fi
                sleep "$fold_ready_sleep"
              done
              if [[ "$fold_embed_status" == "degraded" ]]; then
                if [[ -n "$fold_embed_msg" ]]; then
                  fold_embed_msg="$(printf '%s' "$fold_embed_msg" | LC_ALL=C tr -d '[:cntrl:]')"
                  fold_embed_msg="${fold_embed_msg:0:300}"
                fi
                if [[ -n "$fold_embed_msg" ]]; then
                  warn "${MSG_FOLD_EMBEDDING_ERRORS} (${fold_embed_msg})"
                else
                  warn "$MSG_FOLD_EMBEDDING_ERRORS"
                fi
              fi
            fi
            # Verify that Compose-set Fold wiring and every Fold provider setting
            # configured in .env actually reached Fold's PID 1 environment after the
            # allowlisted start. Compare variable names only: values never leave the
            # container or reach logs.
            expected_fold_env_names=""
            if ! expected_fold_env_names="$(fold_expected_env_names "$SCRIPT_DIR/.env" "$SCRIPT_DIR/docker-compose.yml")"; then
              fail "Could not read expected Fold environment names from $SCRIPT_DIR/docker-compose.yml"
            else
              fold_pid1_env_names="$("${fold_compose[@]}" exec -T -u 1000:1000 fold sh -c 'tr "\n\0" " \n" < /proc/1/environ 2>/dev/null | grep -E "^[A-Za-z_][A-Za-z0-9_]*=" | cut -d= -f1 | sort -u' 2>/dev/null || true)"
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
    else
      DOCKER_SKIP_REASON=""
      DOCKER_SKIP_HOW=""
      diagnose_docker_unreachable "$compose_ps_err"
      warn_unchecked_docker "$DOCKER_SKIP_REASON" "$DOCKER_SKIP_HOW"
    fi
  fi
fi

# If voice-bot check was explicitly requested, verify it over HTTP even when Docker checks did not run.
if (( voice_checked == 0 )) && [[ "${SMOKE_CHECK_VOICE:-auto}" == "1" ]]; then
  vb_code="$(curl -sS --max-time 5 -o /dev/null -w '%{http_code}' "$BASE_URL/voice-bot/health" 2>/dev/null || echo 000)"
  if [[ "$vb_code" == "200" ]]; then
    ok "Voice bot reachable through proxy at /voice-bot/health (HTTP 200)"
  else
    fail "Voice bot /voice-bot/health returned HTTP $vb_code"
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
if [[ "$CHECK_DOCKER" != "1" ]]; then
  echo "Arc answered over HTTP at $BASE_URL, but container and memory-search checks were skipped (SMOKE_CHECK_DOCKER=${CHECK_DOCKER})."
elif (( DOCKER_UNCHECKED_COUNT > 0 )); then
  if [[ "${SMOKE_CHECK_FOLD:-1}" != "0" ]]; then
    echo "Arc answered over HTTP at $BASE_URL, but $DOCKER_UNCHECKED_COUNT container and memory-search check(s) could not run (see warnings above)."
  else
    echo "Arc answered over HTTP at $BASE_URL, but $DOCKER_UNCHECKED_COUNT container check(s) could not run (see warnings above) and Fold memory-search checks were skipped (SMOKE_CHECK_FOLD=0)."
  fi
elif [[ "${SMOKE_CHECK_FOLD:-1}" == "0" ]]; then
  echo "Arc answered at $BASE_URL, but Fold memory-search checks were skipped (SMOKE_CHECK_FOLD=0)."
else
  echo "Arc is up at $BASE_URL"
fi
