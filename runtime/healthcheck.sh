#!/bin/sh
# Healthy when the desktop is off, or when the display answers and noVNC is being served.
case "${DESKTOP:-1}" in
  0 | false | FALSE | False | no | NO | off | OFF) exit 0 ;;
esac
xdpyinfo -display "${DISPLAY:-:1}" >/dev/null 2>&1 || exit 1
curl -fsS -o /dev/null --max-time 3 "http://127.0.0.1:${NOVNC_PORT:-6080}/vnc.html" || exit 1
exit 0
