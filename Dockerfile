# Agency Agent - Full Stack Image
# Based on official OpenClaw image + Plugin + UI
#
# Build:
#   docker build -t agency-agent:latest .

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
RUN npm run build

# ============================================
# Stage 2: Final Runtime (based on OpenClaw)
# ============================================
FROM ghcr.io/openclaw/openclaw:latest

USER root

# Copy built UI
COPY --from=ui-builder --chown=node:node /build/ui/dist /app/ui-dist

# Copy plugin
COPY --chown=node:node plugin /app/plugin

# Apply plugin patches to gateway dist
# See plugin/patches/README.md for details
RUN cd /app && \
    for patch in plugin/patches/gateway-*.mjs; do \
      [ -f "$patch" ] && node "$patch" || true; \
    done

# Create data directories
RUN mkdir -p /data/state /data/workspaces /home/node/.openclaw/jobs \
    && chown -R node:node /data /home/node/.openclaw

ENV OPENCLAW_STATE_DIR=/data/state
ENV OPENCLAW_WORKSPACE_DIR=/data/workspaces
ENV HOME=/home/node

USER node

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
    CMD curl -f http://127.0.0.1:18789/healthz || exit 1

# Ports
EXPOSE 18789 18790

# Default command
CMD ["node", "openclaw.mjs", "gateway", "--bind", "lan", "--port", "18789"]
