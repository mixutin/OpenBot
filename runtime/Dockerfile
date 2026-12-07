# syntax=docker/dockerfile:1
#
# OpenBot agent runtime: the workspace one AI employee works in.
# Debian bookworm, Node.js 22 LTS, Claude Code, common dev tools and a lightweight virtual
# desktop (Xvfb + Openbox + tint2 + Firefox ESR) reachable through noVNC on port 6080.
#
# Build from the repository root:  docker build -t openbot/agent-runtime:latest runtime
# Pin Claude Code:                 --build-arg CLAUDE_CODE_VERSION=2.1.337

ARG NODE_MAJOR=22
ARG DEBIAN_RELEASE=bookworm

# --- Node.js (copied from the official image, so no extra apt repository is needed) ---------
FROM node:${NODE_MAJOR}-${DEBIAN_RELEASE}-slim AS node

# --- Desktop-control MCP server: compile, test and bundle into one file ---------------------
FROM node AS desktop-mcp
WORKDIR /build
COPY desktop-mcp/package.json desktop-mcp/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY desktop-mcp/tsconfig.json ./
COPY desktop-mcp/src ./src
COPY desktop-mcp/test ./test
RUN npm run build && npm test

# --- Runtime image --------------------------------------------------------------------------
FROM debian:${DEBIAN_RELEASE}-slim

ARG CLAUDE_CODE_VERSION=latest

LABEL org.opencontainers.image.title="OpenBot agent runtime" \
      org.opencontainers.image.description="Workspace for an OpenBot AI employee: Linux desktop, browser, dev tools, Claude Code and a desktop-control MCP server." \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.source="https://github.com/mixutin/OpenBot"

SHELL ["/bin/sh", "-eu", "-c"]

# Package versions follow the Debian release; rebuild the image to pick up security updates.
# hadolint ignore=DL3008
RUN export DEBIAN_FRONTEND=noninteractive; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates curl wget git openssh-client gnupg less nano jq ripgrep unzip zip xz-utils \
      procps file tree python3 python3-pip python3-venv build-essential \
      locales tzdata tini \
      xvfb x11-utils x11-xserver-utils xdotool imagemagick x11vnc dbus-x11 \
      openbox tint2 pcmanfm lxterminal adwaita-icon-theme \
      novnc websockify \
      firefox-esr \
      fonts-dejavu fonts-noto-core fonts-noto-color-emoji; \
    sed -i 's/^# *\(en_US.UTF-8 UTF-8\)/\1/' /etc/locale.gen; \
    locale-gen; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/* /var/log/apt /var/log/dpkg.log

# Set after the locale exists, so the install step above doesn't warn about it.
ENV LANG=en_US.UTF-8 \
    LANGUAGE=en_US:en \
    LC_ALL=en_US.UTF-8 \
    TZ=UTC \
    DISPLAY=:1 \
    DESKTOP=1 \
    SCREEN_WIDTH=1280 \
    SCREEN_HEIGHT=800 \
    SCREEN_DEPTH=24 \
    DISABLE_AUTOUPDATER=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    BROWSER=firefox-esr

# Node.js 22 LTS + npm from the official image.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm; \
    ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx; \
    node --version; npm --version

# Claude Code CLI ("claude" on PATH). Updates come from rebuilding the image.
RUN npm install -g --no-audit --no-fund "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}"; \
    npm cache clean --force; \
    rm -rf /root/.npm /tmp/*; \
    claude --version

# Non-root user "agent" (uid 1000). No sudo: the agent can't change the image.
RUN useradd --create-home --home-dir /home/agent --uid 1000 --user-group --shell /bin/bash agent; \
    mkdir -p /home/agent/work; \
    chown -R agent:agent /home/agent; \
    mkdir -p /tmp/.X11-unix; chmod 1777 /tmp/.X11-unix

# Desktop settings, the MCP server and the entrypoint.
COPY desktop/menu.xml /etc/xdg/openbox/menu.xml
COPY desktop/firefox-policies.json /etc/firefox/policies/policies.json
COPY desktop/firefox-policies.json /usr/lib/firefox-esr/distribution/policies.json
COPY desktop/tint2rc desktop/mcp.json /opt/openbot/desktop/
COPY desktop/skel /opt/openbot/desktop/skel
COPY --from=desktop-mcp /build/dist/desktop-mcp.js /opt/openbot/desktop-mcp.js
COPY --chmod=755 entrypoint.sh healthcheck.sh /opt/openbot/
RUN printf '{ "type": "module" }\n' > /opt/openbot/package.json; \
    cp /opt/openbot/desktop/mcp.json /opt/openbot/mcp.json; \
    sed -i 's|<number>4</number>|<number>1</number>|' /etc/xdg/openbox/rc.xml; \
    if [ ! -e /usr/share/novnc/index.html ]; then ln -s vnc.html /usr/share/novnc/index.html; fi; \
    chmod -R a+rX /opt/openbot; \
    sed -i 's/\r$//' /opt/openbot/entrypoint.sh /opt/openbot/healthcheck.sh

USER agent
WORKDIR /home/agent/work

# noVNC + websockify. VNC itself (5900) listens on localhost inside the container only.
EXPOSE 6080

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 CMD ["/opt/openbot/healthcheck.sh"]

ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/opt/openbot/entrypoint.sh"]
