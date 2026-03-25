# Agency Agent - Gateway Image
# OpenClaw + Sidecar + Plugin in one container
# UI is served separately (see Dockerfile.ui)
#
# Build:
#   docker build -t agency-agent-gateway:latest .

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
# Stage 1: Build Sidecar
# ============================================
FROM mcr.microsoft.com/dotnet/sdk:10.0 AS sidecar-builder

WORKDIR /build/sidecar

COPY sidecar/Sidecar.Api/*.csproj ./
RUN dotnet restore

COPY sidecar/Sidecar.Api/ ./
RUN dotnet publish -c Release -o /build/publish

# ============================================
# Stage 2: Final Runtime
# ============================================
# G1 fork of openclaw -- patches baked into source, no runtime patching needed.
# Built from: https://github.com/example-org/openclaw (g1 branch)
FROM ghcr.io/example/image:g1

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

# Copy built Sidecar
COPY --from=sidecar-builder --chown=node:node /build/publish /app/sidecar

# Copy plugin (directory name must match manifest id)
COPY --chown=node:node plugin /app/team-orchestration

# Build minified plugin bundle and remove source files
RUN cd /app/team-orchestration \
    && NODE_ENV=development npm ci \
    && node scripts/build.mjs \
    && rm -rf src/ index.ts prompts/ node_modules/ tsconfig.json \
    && echo 'const plugin = require("./dist/index.js"); module.exports = plugin;' > index.js \
    && sed -i 's/"entry": "index.ts"/"entry": "index.js"/' openclaw.plugin.json

# Stamp build info (resolved from .git in the git-info stage)
COPY --from=git-info /tmp/build-info.json /app/team-orchestration/build-info.json

# Copy deploy files (start script + seed config)
COPY --chown=node:node deploy /app/deploy
RUN chmod +x /app/deploy/start.sh

# Note: gateway patches are baked into the G1 fork's source.
# The gateway-anthropic-oauth-urls.mjs patch runs as a postinstall hook in the fork.
# Only the plugin dist patches (if any) need runtime application.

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

# ── Jiti build-time warm-up ──────────────────────────────────────────
# Jiti (TypeScript JIT compiler) defaults fsCache to true and writes to
# node_modules/.cache/jiti when it exists. Pre-create the directory and
# trigger compilation at build time so the cache is baked into the image
# layer. This cuts container start-up from 26-112s to <2s.
RUN mkdir -p /app/node_modules/.cache/jiti \
    && mkdir -p /home/node/.openclaw \
    && echo '{"agents":{"list":[]}}' > /home/node/.openclaw/openclaw.json \
    && chown -R node:node /home/node/.openclaw /app/node_modules/.cache
# Run warm-up as node user (cache files must be owned by node for runtime)
RUN su -s /bin/sh node -c ' \
    cd /app && node -e " \
      const path = require(\"path\"); \
      const fs = require(\"fs\"); \
      const distDir = \"/app/dist\"; \
      const chunk = fs.readdirSync(distDir).find(f => f.startsWith(\"model-catalog.runtime\")); \
      if (!chunk) { console.warn(\"model-catalog.runtime chunk not found\"); process.exit(0); } \
      console.log(\"Warming Jiti cache via\", chunk); \
      const t0 = Date.now(); \
      try { \
        const { loadModelCatalog } = require(path.join(distDir, chunk)); \
        loadModelCatalog() \
          .then(() => console.log(\"Jiti cache warmed in\", Date.now() - t0, \"ms\")) \
          .catch(e => console.log(\"Warm-up partial (expected):\", e.message, \"- cache still populated in\", Date.now() - t0, \"ms\")); \
      } catch (e) { \
        console.log(\"Warm-up partial (expected):\", e.message, \"- cache still populated in\", Date.now() - t0, \"ms\"); \
      } \
    " \
'
# Copy Jiti cache from /tmp/jiti (where Jiti writes by default) to the
# persistent image-layer path. The G1 fork patch points runtime Jiti to
# node_modules/.cache/jiti, so this cache is reused on container start.
RUN cp -r /tmp/jiti/* /app/node_modules/.cache/jiti/ 2>/dev/null; \
    chown -R node:node /app/node_modules/.cache/jiti; \
    echo "Jiti cache: $(ls /app/node_modules/.cache/jiti/ | wc -l) files baked into image"

WORKDIR /app

# Health check: sidecar alive AND gateway warm-up complete
HEALTHCHECK --interval=30s --timeout=10s --start-period=120s --retries=3 \
    CMD test -f /tmp/gateway-ready && curl -f http://127.0.0.1:8080/health || exit 1

# Ports: Sidecar (8080), Gateway (18789), Bridge (18790)
EXPOSE 8080 18789 18790

# Override base image entrypoint and start both services
ENTRYPOINT []
CMD ["sh", "/app/deploy/start.sh"]
