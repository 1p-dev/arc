# Agency Agent - Full Stack Image
# OpenClaw + Sidecar + UI in one container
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
ARG VITE_SIDECAR_URL=""
ENV VITE_SIDECAR_URL=$VITE_SIDECAR_URL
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
FROM ghcr.io/openclaw/openclaw:latest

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

# Copy built UI
COPY --from=ui-builder --chown=node:node /build/ui/dist /app/ui-dist

# Copy built Sidecar
COPY --from=sidecar-builder --chown=node:node /build/publish /app/sidecar

# Copy plugin
COPY --chown=node:node plugin /app/plugin

# Copy start script
COPY --chown=node:node start.sh /app/start.sh
RUN chmod +x /app/start.sh

# Apply plugin patches to gateway dist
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
WORKDIR /app

# Health check (check both services)
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s --retries=3 \
    CMD curl -f http://127.0.0.1:18789/healthz && curl -f http://127.0.0.1:8080/health || exit 1

# Ports: Gateway (18789), Bridge (18790), Sidecar Public (8080), Sidecar Internal (8081)
EXPOSE 18789 18790 8080 8081

# Override base image entrypoint and start both services
ENTRYPOINT []
CMD ["sh", "/app/start.sh"]
