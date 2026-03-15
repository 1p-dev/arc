# Agency Agent - Full Stack Image
# OpenClaw + Sidecar + UI in one container
#
# Build:
#   docker build -t agency-agent:latest .

# ============================================
# Stage 0: Resolve git commit hash
# ============================================
FROM alpine:3.21 AS git-info
COPY .git/ /tmp/git/
RUN REF=$(sed 's|ref: ||' /tmp/git/HEAD); \
    if [ -f "/tmp/git/refs/${REF}" ]; then \
      COMMIT=$(cat "/tmp/git/refs/${REF}"); \
    elif [ -f /tmp/git/packed-refs ]; then \
      COMMIT=$(grep " ${REF}$" /tmp/git/packed-refs | cut -c1-40); \
    else \
      COMMIT="$REF"; \
    fi; \
    printf '{"commit":"%s","builtAt":"%s"}' \
      "$(echo "$COMMIT" | cut -c1-7)" \
      "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > /tmp/build-info.json

# ============================================
# Stage 1: Build UI
# ============================================
FROM node:22-bookworm-slim AS ui-builder

RUN corepack enable && corepack prepare pnpm@10.23.0 --activate

WORKDIR /build/ui

COPY ui/package.json ui/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --legacy-peer-deps

COPY ui/ ./
ARG VITE_API_URL=""
ARG VITE_AUTH_MODE=""
ARG VITE_SITE_URL=""
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_AUTH_MODE=$VITE_AUTH_MODE
ENV VITE_SITE_URL=$VITE_SITE_URL
RUN npm run build

# ============================================
# Stage 2: Build Sidecar
# ============================================
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS sidecar-builder

WORKDIR /build/sidecar

COPY sidecar/Sidecar.Api/*.csproj ./
RUN dotnet restore

COPY sidecar/Sidecar.Api/ ./
RUN dotnet publish -c Release -o /build/publish

# ============================================
# Stage 3: Final Runtime
# ============================================
# openclaw 2026.3.13-1
FROM ghcr.io/openclaw/openclaw@sha256:a5a4c83b773aca85a8ba99cf155f09afa33946c0aa5cc6a9ccb6162738b5da02

USER root

# Install .NET ASP.NET Core runtime
RUN apt-get update && apt-get install -y --no-install-recommends \
    wget \
    && wget https://dot.net/v1/dotnet-install.sh -O dotnet-install.sh \
    && chmod +x dotnet-install.sh \
    && ./dotnet-install.sh --channel 10.0 --runtime aspnetcore --install-dir /usr/share/dotnet \
    && ln -s /usr/share/dotnet/dotnet /usr/bin/dotnet \
    && rm dotnet-install.sh \
    && apt-get remove -y wget \
    && apt-get autoremove -y \
    && rm -rf /var/lib/apt/lists/*

# Install agent toolbox + Playwright system dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    # Playwright/Chromium deps
    libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libxkbcommon0 \
    libatspi2.0-0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
    libgbm1 libasound2 libdbus-1-3 \
    # Media processing
    ffmpeg \
    # PDF text extraction
    poppler-utils \
    # Document format conversion
    pandoc \
    # Diagram generation from dot/mermaid
    graphviz \
    # Data wrangling
    jq sqlite3 \
    # Archive/compression
    zip \
    # Network/sync
    rsync rclone \
    # Python package manager (for pip-installable tools)
    python3-pip \
    && rm -rf /var/lib/apt/lists/*
# Chrome Headless Shell (latest stable from Chrome for Testing)
RUN CHROME_JSON=$(curl -fsSL https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json) \
    && CHROME_URL=$(echo "$CHROME_JSON" | jq -r '.channels.Stable.downloads["chrome-headless-shell"][] | select(.platform=="linux64") .url') \
    && CHROME_VERSION=$(echo "$CHROME_JSON" | jq -r '.channels.Stable.version') \
    && curl -fsSL "$CHROME_URL" -o /tmp/chrome-headless-shell.zip \
    && unzip -q /tmp/chrome-headless-shell.zip -d /opt \
    && mv /opt/chrome-headless-shell-linux64 /opt/chrome-headless-shell \
    && ln -s /opt/chrome-headless-shell/chrome-headless-shell /usr/local/bin/chrome-headless-shell \
    && rm /tmp/chrome-headless-shell.zip \
    && echo "Chrome Headless Shell $CHROME_VERSION installed"
ENV PLAYWRIGHT_BROWSERS_PATH=/home/node/.cache/ms-playwright
RUN npm install -g playwright-core \
    && playwright-core install chromium \
    && chown -R node:node /home/node/.cache

# Install Claude Code CLI (for setup-token auth flow)
RUN npm install -g @anthropic-ai/claude-code && npm cache clean --force

# Copy built UI
COPY --from=ui-builder --chown=node:node /build/ui/dist /app/ui-dist

# Copy built Sidecar
COPY --from=sidecar-builder --chown=node:node /build/publish /app/sidecar

# Copy plugin (directory name must match manifest id)
COPY --chown=node:node plugin /app/team-orchestration

# Stamp build info (resolved from .git in the git-info stage)
COPY --from=git-info /tmp/build-info.json /app/team-orchestration/build-info.json

# Copy deploy files (start script + seed config)
COPY --chown=node:node deploy /app/deploy
RUN chmod +x /app/deploy/start.sh

# Apply plugin patches to gateway dist (fail the build if any patch fails)
RUN cd /app && \
    for patch in team-orchestration/patches/gateway-*.mjs; do \
      [ -f "$patch" ] && echo "Applying $patch..." && node "$patch"; \
    done

# Create data directories (including persistent toolbox)
RUN mkdir -p /data/state /data/tools/bin /data/tools/pip /data/tools/npm \
    /home/node/.openclaw/jobs \
    && chown -R node:node /data /home/node/.openclaw

ENV OPENCLAW_STATE_DIR=/data/state
ENV HOME=/home/node
# Persistent toolbox paths (survive container rebuilds via /data volume)
ENV TOOLBOX_DIR=/data/tools
ENV PIP_TARGET=/data/tools/pip
ENV PYTHONPATH=/data/tools/pip
ENV PATH="/data/tools/bin:/data/tools/pip/bin:/data/tools/npm/bin:${PATH}"

WORKDIR /app

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
    CMD curl -f http://127.0.0.1:8080/health || exit 1

# Ports: Sidecar (8080), Gateway (18789), Bridge (18790)
EXPOSE 8080 18789 18790

# Override base image entrypoint and start both services
ENTRYPOINT []
CMD ["sh", "/app/deploy/start.sh"]
