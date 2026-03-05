# Agency Agent - Full Stack Image
# Includes: OpenClaw Gateway + Job Orchestration Plugin + UI
#
# Build:
#   docker build -t agency-agent:latest .
#
# Build with browser support:
#   docker build --build-arg INSTALL_BROWSER=1 -t agency-agent:latest .

FROM node:22-bookworm-slim AS base

RUN corepack enable && corepack prepare pnpm@10.23.0 --activate

# ============================================
# Stage 1: Build UI
# ============================================
FROM base AS ui-builder

WORKDIR /build/ui

# Copy UI source
COPY ui/package.json ui/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --legacy-peer-deps

COPY ui/ ./
RUN npm run build

# ============================================
# Stage 2: Build OpenClaw Gateway
# ============================================
FROM base AS gateway-builder

# Install Bun (required for some OpenClaw build scripts)
RUN apt-get update && apt-get install -y --no-install-recommends curl \
    && curl -fsSL https://bun.sh/install | bash \
    && apt-get clean && rm -rf /var/lib/apt/lists/*
ENV PATH="/root/.bun/bin:${PATH}"

WORKDIR /build/openclaw

# Copy OpenClaw source
COPY openclaw/package.json openclaw/pnpm-lock.yaml openclaw/pnpm-workspace.yaml openclaw/.npmrc ./
COPY openclaw/patches ./patches
COPY openclaw/scripts ./scripts
COPY openclaw/ui/package.json ./ui/package.json

# Use BuildKit cache for pnpm store
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    NODE_OPTIONS=--max-old-space-size=2048 pnpm install --frozen-lockfile

COPY openclaw/ ./

# Build gateway
RUN pnpm build

# ============================================
# Stage 3: Final Runtime Image
# ============================================
FROM base AS runtime

# Build args
ARG INSTALL_BROWSER=""
ARG INSTALL_DOCKER_CLI=""

# Install runtime dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    && apt-get clean && rm -rf /var/lib/apt/lists/*

# Optional: Install Chromium for browser automation
RUN if [ -n "$INSTALL_BROWSER" ]; then \
      apt-get update && \
      apt-get install -y --no-install-recommends xvfb chromium && \
      apt-get clean && rm -rf /var/lib/apt/lists/*; \
    fi

# Optional: Install Docker CLI for sandbox
RUN if [ -n "$INSTALL_DOCKER_CLI" ]; then \
      apt-get update && \
      apt-get install -y --no-install-recommends docker.io && \
      apt-get clean && rm -rf /var/lib/apt/lists/*; \
    fi

# Create app user
RUN useradd -m -s /bin/bash agency

WORKDIR /app

# Copy built gateway
COPY --from=gateway-builder --chown=agency:agency /build/openclaw/dist ./dist
COPY --from=gateway-builder --chown=agency:agency /build/openclaw/node_modules ./node_modules
COPY --from=gateway-builder --chown=agency:agency /build/openclaw/package.json ./
COPY --from=gateway-builder --chown=agency:agency /build/openclaw/openclaw.mjs ./
COPY --from=gateway-builder --chown=agency:agency /build/openclaw/skills ./skills
COPY --from=gateway-builder --chown=agency:agency /build/openclaw/extensions ./extensions

# Copy built UI to gateway's static dir
COPY --from=ui-builder --chown=agency:agency /build/ui/dist ./ui/dist

# Copy plugin
COPY --chown=agency:agency plugin ./plugin

# Apply plugin patches to gateway dist
# Patches modify gateway runtime for plugin compatibility
# See plugin/patches/README.md for details
RUN cd /app && \
    for patch in plugin/patches/gateway-*.mjs; do \
      [ -f "$patch" ] && node "$patch" || true; \
    done

# Create directories for runtime
RUN mkdir -p /home/agency/.openclaw /data/workspaces /data/state \
    && chown -R agency:agency /home/agency /data

# Symlink for CLI
RUN ln -sf /app/openclaw.mjs /usr/local/bin/openclaw \
    && chmod 755 /app/openclaw.mjs

ENV NODE_ENV=production
ENV HOME=/home/agency
ENV OPENCLAW_STATE_DIR=/data/state
ENV OPENCLAW_WORKSPACE_DIR=/data/workspaces

USER agency

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
    CMD curl -f http://127.0.0.1:18789/healthz || exit 1

# Ports
EXPOSE 18789 18790

# Default command: start gateway
# Override with docker run args for different modes
CMD ["node", "openclaw.mjs", "gateway", "--bind", "lan", "--port", "18789"]
