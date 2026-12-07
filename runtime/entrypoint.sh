#!/bin/sh
# OpenBot agent runtime entrypoint (POSIX sh).
#
# Starts the virtual desktop (dbus, Xvfb on :1, Openbox, panel, desktop icons, x11vnc on
# localhost:5900, websockify + noVNC on 0.0.0.0:6080, password-protected when NOVNC_PASSWORD
# is set), restarts any part that crashes, then
# stays up so the OpenBot server can `docker exec` Claude Code and other commands.
# Set DESKTOP=0 for a shell-only environment. Logs go to /tmp/openbot-runtime.log.
#
# Any arguments are run as a command once the desktop is up; the container stops when it exits.

set -u

LOG=${OPENBOT_RUNTIME_LOG:-/tmp/openbot-runtime.log}
STOP_FLAG=/tmp/.openbot-runtime-stopping
SKEL=/opt/openbot/desktop/skel
DISPLAY_NUM=1
VNC_PORT=5900
NOVNC_PORT=${NOVNC_PORT:-6080}
export DISPLAY=":$DISPLAY_NUM"
export HOME="${HOME:-/home/agent}"

rm -f "$STOP_FLAG"
: >>"$LOG" 2>/dev/null || LOG=/dev/null

log() {
  printf '%s [openbot-runtime] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$LOG" >&2
}

# --- Settings -------------------------------------------------------------------------------

number_or_default() {
  # $1 = variable name, $2 = value, $3 = default, $4 = minimum, $5 = maximum
  case "$2" in
    '' | *[!0-9]*)
      [ -n "$2" ] && log "$1 must be a whole number, got \"$2\". Using $3."
      echo "$3"
      return
      ;;
  esac
  if [ "$2" -lt "$4" ] || [ "$2" -gt "$5" ]; then
    log "$1 must be between $4 and $5, got $2. Using $3."
    echo "$3"
    return
  fi
  echo "$2"
}

SCREEN_WIDTH=$(number_or_default SCREEN_WIDTH "${SCREEN_WIDTH:-}" 1280 640 7680)
SCREEN_HEIGHT=$(number_or_default SCREEN_HEIGHT "${SCREEN_HEIGHT:-}" 800 480 4320)
SCREEN_DEPTH=$(number_or_default SCREEN_DEPTH "${SCREEN_DEPTH:-}" 24 16 24)
case "$SCREEN_DEPTH" in 16 | 24) ;; *) log "SCREEN_DEPTH must be 16 or 24. Using 24."; SCREEN_DEPTH=24 ;; esac

case "${DESKTOP:-1}" in
  0 | false | FALSE | False | no | NO | off | OFF) DESKTOP_ENABLED=0 ;;
  *) DESKTOP_ENABLED=1 ;;
esac

if [ -n "${TZ:-}" ] && [ ! -f "/usr/share/zoneinfo/$TZ" ]; then
  log "Time zone \"$TZ\" is unknown. Use a name like Europe/Helsinki or America/New_York. The desktop uses UTC instead."
  export TZ=UTC
fi

# --- Home folder ----------------------------------------------------------------------------

prepare_home() {
  if ! mkdir -p "$HOME/work" 2>/dev/null; then
    log "Can't write to $HOME. Check that the home volume is owned by uid $(id -u)."
    return
  fi
  # Seed desktop settings once; later changes made by the agent or a person are kept.
  marker="$HOME/.config/openbot/desktop-seeded"
  if [ -d "$SKEL" ] && [ ! -f "$marker" ]; then
    cp -R "$SKEL/." "$HOME/" 2>/dev/null || log "Could not copy the default desktop settings into $HOME."
    mkdir -p "$HOME/Desktop"
    for app in firefox-esr lxterminal pcmanfm; do
      if [ -f "/usr/share/applications/$app.desktop" ]; then
        cp "/usr/share/applications/$app.desktop" "$HOME/Desktop/$app.desktop"
        chmod +x "$HOME/Desktop/$app.desktop"
      fi
    done
    ln -sfn "$HOME/work" "$HOME/Desktop/work" 2>/dev/null || true
    mkdir -p "$(dirname "$marker")" && date -u +%Y-%m-%dT%H:%M:%SZ >"$marker"
  fi
}

# --- Process supervision --------------------------------------------------------------------

# supervise NAME COMMAND [ARGS...]: run COMMAND in the background and restart it when it exits,
# backing off up to 30 seconds while it keeps crashing.
supervise() {
  name=$1
  shift
  (
    trap 'exit 0' TERM INT
    failures=0
    while :; do
      started=$(date +%s)
      "$@" >>"$LOG" 2>&1
      status=$?
      [ -f "$STOP_FLAG" ] && exit 0
      if [ $(($(date +%s) - started)) -ge 60 ]; then failures=0; fi
      failures=$((failures + 1))
      delay=$((failures * 2))
      [ "$delay" -gt 30 ] && delay=30
      log "$name stopped (exit status $status). Restarting in ${delay}s."
      sleep "$delay"
    done
  ) &
  log "Started $name."
}

shutdown() {
  trap '' TERM INT HUP
  log "Stopping."
  : >"$STOP_FLAG"
  # Everything this script started shares its process group.
  kill -TERM 0 2>/dev/null
  wait
  exit "${1:-0}"
}
trap 'shutdown 0' TERM INT HUP

# --- Desktop parts --------------------------------------------------------------------------

run_xvfb() {
  # A container restart leaves the old lock and socket behind; Xvfb refuses to start with them.
  rm -f "/tmp/.X$DISPLAY_NUM-lock" "/tmp/.X11-unix/X$DISPLAY_NUM"
  Xvfb "$DISPLAY" -screen 0 "${SCREEN_WIDTH}x${SCREEN_HEIGHT}x${SCREEN_DEPTH}" \
    -dpi 96 -nolisten tcp -noreset +extension RANDR +extension GLX
}

x_ready() {
  [ -S "/tmp/.X11-unix/X$DISPLAY_NUM" ] && xdpyinfo -display "$DISPLAY" >/dev/null 2>&1
}

wait_for_x() {
  tries=0
  while [ "$tries" -lt 150 ]; do
    x_ready && return 0
    sleep 0.2
    tries=$((tries + 1))
  done
  return 1
}

# Children that need X wait for it, so they come back cleanly after an Xvfb restart.
with_x() {
  wait_for_x || return 1
  "$@"
}

run_x11vnc() {
  wait_for_x || return 1
  if [ -n "${VNC_PASSWORD:-}" ]; then
    vnc_dir=/tmp/openbot-vnc
    mkdir -p "$vnc_dir" && chmod 700 "$vnc_dir"
    x11vnc -storepasswd "$VNC_PASSWORD" "$vnc_dir/passwd" >/dev/null 2>&1 || return 1
    auth="-rfbauth $vnc_dir/passwd"
  else
    auth="-nopw"
  fi
  # $auth is intentionally unquoted: it holds an option and its value.
  # shellcheck disable=SC2086
  x11vnc -display "$DISPLAY" -rfbport "$VNC_PORT" -localhost -forever -shared -noxdamage \
    -noipv6 -quiet -ncache 0 $auth
}

start_desktop() {
  mkdir -p /tmp/.X11-unix 2>/dev/null && chmod 1777 /tmp/.X11-unix 2>/dev/null

  if command -v dbus-launch >/dev/null 2>&1; then
    # Session bus for the desktop apps; exec'd commands can source this file to join it.
    if dbus-launch --sh-syntax >/tmp/openbot-dbus.env 2>>"$LOG"; then
      . /tmp/openbot-dbus.env
      export DBUS_SESSION_BUS_ADDRESS
      log "Started dbus."
    else
      log "Could not start dbus; desktop apps will run without it."
    fi
  fi

  supervise Xvfb run_xvfb
  if wait_for_x; then
    log "Display $DISPLAY is up (${SCREEN_WIDTH}x${SCREEN_HEIGHT}x${SCREEN_DEPTH})."
  else
    log "Display $DISPLAY did not come up within 30s; the other desktop parts will keep retrying. See $LOG."
  fi

  supervise openbox with_x openbox
  supervise panel with_x tint2 -c /opt/openbot/desktop/tint2rc
  supervise desktop-icons with_x pcmanfm --desktop --profile default
  supervise x11vnc run_x11vnc
  supervise websockify run_websockify
}

run_websockify() {
  if [ -n "${NOVNC_PASSWORD:-}" ]; then
    # The OpenBot server sends this per-agent password (Basic auth) when it relays the desktop,
    # so other containers on the agents' network can't open it. The web page itself stays open
    # (the health check loads it); only the VNC websocket needs the password.
    websockify --web /usr/share/novnc --auth-plugin BasicHTTPAuth --auth-source "openbot:$NOVNC_PASSWORD" \
      "0.0.0.0:$NOVNC_PORT" "localhost:$VNC_PORT"
  else
    websockify --web /usr/share/novnc "0.0.0.0:$NOVNC_PORT" "localhost:$VNC_PORT"
  fi
}

# --- Main -----------------------------------------------------------------------------------

log "OpenBot agent runtime starting as $(id -un) (uid $(id -u))."
prepare_home

if [ "$DESKTOP_ENABLED" = 1 ]; then
  start_desktop
else
  log "Desktop turned off (DESKTOP=${DESKTOP:-}). Shell tools only."
fi

if [ "$#" -gt 0 ]; then
  "$@"
  shutdown $?
fi

log "Ready."
# Keep running; sleep in the background so signals are handled straight away.
while :; do
  sleep 3600 &
  wait $!
done
