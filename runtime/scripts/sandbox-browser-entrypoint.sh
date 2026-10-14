#!/usr/bin/env bash
set -euo pipefail

CHROME_PID=""
CHILD_PIDS=()

remember_child() {
  CHILD_PIDS+=("$1")
}

shutdown_children() {
  local exit_code=$?
  trap - EXIT TERM INT

  # The runtime requests Browser.close before stopping a managed container.
  # Keep this signal path as a fallback for direct container shutdown, and stop
  # Chromium before the display and supporting processes disappear.
  if [[ -n "${CHROME_PID}" ]] && kill -0 "${CHROME_PID}" 2>/dev/null; then
    kill -TERM "${CHROME_PID}" 2>/dev/null || true
    for _ in $(seq 1 80); do
      if ! kill -0 "${CHROME_PID}" 2>/dev/null; then
        break
      fi
      sleep 0.1
    done
  fi

  for child_pid in "${CHILD_PIDS[@]}"; do
    if [[ "${child_pid}" != "${CHROME_PID}" ]]; then
      kill -TERM "${child_pid}" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
  exit "${exit_code}"
}

trap shutdown_children EXIT TERM INT

dedupe_chrome_args() {
  local -A seen_args=()
  local -a unique_args=()

  for arg in "${CHROME_ARGS[@]}"; do
    if [[ -n "${seen_args["$arg"]:+x}" ]]; then
      continue
    fi
    seen_args["$arg"]=1
    unique_args+=("$arg")
  done

  CHROME_ARGS=("${unique_args[@]}")
}

export DISPLAY=:1
export HOME="${PLAYER_ONE_BROWSER_HOME:-${PLAYER_ONE_BROWSER_HOME:-/tmp/player-one-home}}"
export XDG_CONFIG_HOME="${HOME}/.config"
export XDG_CACHE_HOME="${HOME}/.cache"

CDP_PORT="${PLAYER_ONE_BROWSER_CDP_PORT:-${PLAYER_ONE_BROWSER_CDP_PORT:-9222}}"
CDP_SOURCE_RANGE="${PLAYER_ONE_BROWSER_CDP_SOURCE_RANGE:-${PLAYER_ONE_BROWSER_CDP_SOURCE_RANGE:-}}"
VNC_PORT="${PLAYER_ONE_BROWSER_VNC_PORT:-${PLAYER_ONE_BROWSER_VNC_PORT:-5900}}"
NOVNC_PORT="${PLAYER_ONE_BROWSER_NOVNC_PORT:-${PLAYER_ONE_BROWSER_NOVNC_PORT:-6080}}"
ENABLE_NOVNC="${PLAYER_ONE_BROWSER_ENABLE_NOVNC:-${PLAYER_ONE_BROWSER_ENABLE_NOVNC:-1}}"
HEADLESS="${PLAYER_ONE_BROWSER_HEADLESS:-${PLAYER_ONE_BROWSER_HEADLESS:-0}}"
ALLOW_NO_SANDBOX="${PLAYER_ONE_BROWSER_NO_SANDBOX:-${PLAYER_ONE_BROWSER_NO_SANDBOX:-0}}"
NOVNC_PASSWORD="${PLAYER_ONE_BROWSER_NOVNC_PASSWORD:-${PLAYER_ONE_BROWSER_NOVNC_PASSWORD:-}}"
DISABLE_GRAPHICS_FLAGS="${PLAYER_ONE_BROWSER_DISABLE_GRAPHICS_FLAGS:-1}"
DISABLE_EXTENSIONS="${PLAYER_ONE_BROWSER_DISABLE_EXTENSIONS:-1}"
RENDERER_PROCESS_LIMIT="${PLAYER_ONE_BROWSER_RENDERER_PROCESS_LIMIT:-2}"
START_URL="${PLAYER_ONE_BROWSER_START_URL:-${PLAYER_ONE_BROWSER_START_URL:-about:blank}}"
BROWSER_EXECUTABLE="${PLAYER_ONE_BROWSER_EXECUTABLE_PATH:-${PLAYER_ONE_BROWSER_EXECUTABLE_PATH:-chromium}}"
SCREEN_WIDTH="${PLAYER_ONE_BROWSER_SCREEN_WIDTH:-${PLAYER_ONE_BROWSER_SCREEN_WIDTH:-1440}}"
SCREEN_HEIGHT="${PLAYER_ONE_BROWSER_SCREEN_HEIGHT:-${PLAYER_ONE_BROWSER_SCREEN_HEIGHT:-900}}"

if [[ ! "${SCREEN_WIDTH}" =~ ^[0-9]+$ || "${SCREEN_WIDTH}" -lt 320 ]]; then
  echo "PLAYER_ONE_BROWSER_SCREEN_WIDTH must be an integer of at least 320" >&2
  exit 1
fi
if [[ ! "${SCREEN_HEIGHT}" =~ ^[0-9]+$ || "${SCREEN_HEIGHT}" -lt 240 ]]; then
  echo "PLAYER_ONE_BROWSER_SCREEN_HEIGHT must be an integer of at least 240" >&2
  exit 1
fi
if [[ ! -x "${BROWSER_EXECUTABLE}" ]]; then
  echo "PLAYER_ONE_BROWSER_EXECUTABLE_PATH is not executable: ${BROWSER_EXECUTABLE}" >&2
  exit 1
fi

mkdir -p "${HOME}" "${HOME}/.chrome" "${XDG_CONFIG_HOME}" "${XDG_CACHE_HOME}"
if [[ ! -d /tmp/.X11-unix ]]; then
  mkdir -p /tmp/.X11-unix
  chmod 1777 /tmp/.X11-unix
fi

if [[ "${HEADLESS}" == "1" ]]; then
  CHROME_ARGS=(
    "--headless=new"
  )
else
  CHROME_ARGS=(
    "--no-startup-window"
    "--start-maximized"
    "--window-position=0,0"
    "--window-size=${SCREEN_WIDTH},${SCREEN_HEIGHT}"
  )

  # Xtigervnc is both the X server and VNC server. Unlike x11vnc over a fixed
  # Xvfb screen, it accepts RFB SetDesktopSize requests, which is what noVNC's
  # resize=remote mode sends when the preview pane changes size.
  if [[ -z "${NOVNC_PASSWORD}" ]]; then
    NOVNC_PASSWORD="$(< /proc/sys/kernel/random/uuid)"
    NOVNC_PASSWORD="${NOVNC_PASSWORD//-/}" # secret-scan-ok: generated ephemeral VNC credential
    NOVNC_PASSWORD="${NOVNC_PASSWORD:0:8}" # secret-scan-ok: generated ephemeral VNC credential
  fi
  NOVNC_PASSWD_FILE="${HOME}/.vnc/passwd"
  mkdir -p "${HOME}/.vnc"
  printf '%s' "${NOVNC_PASSWORD}" | tigervncpasswd -f > "${NOVNC_PASSWD_FILE}"
  chmod 600 "${NOVNC_PASSWD_FILE}"

  Xtigervnc :1 \
    -geometry "${SCREEN_WIDTH}x${SCREEN_HEIGHT}" \
    -depth 24 \
    -rfbport "${VNC_PORT}" \
    -rfbauth "${NOVNC_PASSWD_FILE}" \
    -SecurityTypes VncAuth \
    -localhost yes \
    -AlwaysShared \
    -AcceptSetDesktopSize \
    -ac \
    -nolisten tcp &
  remember_child "$!"

  for _ in $(seq 1 50); do
    if xset -display "${DISPLAY}" q >/dev/null 2>&1; then
      break
    fi
    sleep 0.1
  done
  if ! xset -display "${DISPLAY}" q >/dev/null 2>&1; then
    echo "TigerVNC display did not become ready" >&2
    exit 1
  fi

  # A window manager keeps Chromium maximised when TigerVNC changes the
  # virtual screen size in response to the viewer.
  #
  # Chromium is started with --no-startup-window, so it has no window until the
  # runtime opens the first tab over CDP. Openbox is the only component that
  # sees those later windows, so "maximised" is declared as a rule matching
  # every window class rather than issued once at start-up (#672). Rewriting the
  # file on every boot keeps a container restart idempotent and stops a config
  # from an older image surviving. Kept byte-identical to
  # VISUAL_BROWSER_OPENBOX_CONFIG_XML in src/browser/visual-browser-openbox.ts,
  # which the parity test in visual-browser-openbox.test.ts enforces.
  OPENBOX_CONFIG="${XDG_CONFIG_HOME}/openbox/rc.xml"
  mkdir -p "$(dirname "${OPENBOX_CONFIG}")"
  cat > "${OPENBOX_CONFIG}" <<'OPENBOX_RC'
<?xml version="1.0" encoding="UTF-8"?>
<openbox_config xmlns="http://openbox.org/3.4/rc">
  <applications>
    <application class="*">
      <maximized>yes</maximized>
    </application>
  </applications>
</openbox_config>
OPENBOX_RC

  openbox --sm-disable --config-file "${OPENBOX_CONFIG}" &
  remember_child "$!"

  # A window that maps before openbox owns the display is never managed, and so
  # is never maximised. Wait for the window manager before Chromium starts.
  for _ in $(seq 1 50); do
    if wmctrl -m >/dev/null 2>&1; then
      break
    fi
    sleep 0.1
  done
  if ! wmctrl -m >/dev/null 2>&1; then
    echo "openbox did not claim ${DISPLAY}; browser windows may not open maximised" >&2
  fi
fi

if [[ "${CDP_PORT}" -ge 65535 ]]; then
  CHROME_CDP_PORT="$((CDP_PORT - 1))"
else
  CHROME_CDP_PORT="$((CDP_PORT + 1))"
fi

CHROME_ARGS+=(
  "--remote-debugging-address=127.0.0.1"
  "--remote-debugging-port=${CHROME_CDP_PORT}"
  "--user-data-dir=${HOME}/.chrome"
  "--no-first-run"
  "--no-default-browser-check"
  "--disable-infobars"
  "--disable-dev-shm-usage"
  "--disable-background-networking"
  "--disable-features=TranslateUI"
  "--disable-breakpad"
  "--disable-crash-reporter"
  "--no-zygote"
  "--metrics-recording-only"
)

DISABLE_GRAPHICS_FLAGS_LOWER="${DISABLE_GRAPHICS_FLAGS,,}"
if [[ "${DISABLE_GRAPHICS_FLAGS_LOWER}" == "1" || "${DISABLE_GRAPHICS_FLAGS_LOWER}" == "true" || "${DISABLE_GRAPHICS_FLAGS_LOWER}" == "yes" || "${DISABLE_GRAPHICS_FLAGS_LOWER}" == "on" ]]; then
  CHROME_ARGS+=(
    "--disable-3d-apis"
    "--disable-gpu"
    "--disable-software-rasterizer"
  )
fi

DISABLE_EXTENSIONS_LOWER="${DISABLE_EXTENSIONS,,}"
if [[ "${DISABLE_EXTENSIONS_LOWER}" == "1" || "${DISABLE_EXTENSIONS_LOWER}" == "true" || "${DISABLE_EXTENSIONS_LOWER}" == "yes" || "${DISABLE_EXTENSIONS_LOWER}" == "on" ]]; then
  CHROME_ARGS+=(
    "--disable-extensions"
  )
fi

if [[ "${RENDERER_PROCESS_LIMIT}" =~ ^[0-9]+$ && "${RENDERER_PROCESS_LIMIT}" -gt 0 ]]; then
  CHROME_ARGS+=("--renderer-process-limit=${RENDERER_PROCESS_LIMIT}")
fi

if [[ "${ALLOW_NO_SANDBOX}" == "1" ]]; then
  CHROME_ARGS+=(
    "--no-sandbox"
    "--disable-setuid-sandbox"
  )
fi

dedupe_chrome_args
if [[ "${HEADLESS}" == "1" ]]; then
  "${BROWSER_EXECUTABLE}" "${CHROME_ARGS[@]}" -- "${START_URL}" &
else
  "${BROWSER_EXECUTABLE}" "${CHROME_ARGS[@]}" &
fi
CHROME_PID="$!"
remember_child "${CHROME_PID}"

for _ in $(seq 1 50); do
  if curl -sS --max-time 1 "http://127.0.0.1:${CHROME_CDP_PORT}/json/version" >/dev/null; then
    break
  fi
  sleep 0.1
done

SOCAT_LISTEN_ADDR="TCP-LISTEN:${CDP_PORT},fork,reuseaddr,bind=0.0.0.0"
if [[ -n "${CDP_SOURCE_RANGE}" ]]; then
  SOCAT_LISTEN_ADDR="${SOCAT_LISTEN_ADDR},range=${CDP_SOURCE_RANGE}"
fi
socat "${SOCAT_LISTEN_ADDR}" "TCP:127.0.0.1:${CHROME_CDP_PORT}" &
remember_child "$!"

if [[ "${ENABLE_NOVNC}" == "1" && "${HEADLESS}" != "1" ]]; then
  websockify --web /usr/share/novnc/ "${NOVNC_PORT}" "localhost:${VNC_PORT}" &
  remember_child "$!"
fi

wait -n
