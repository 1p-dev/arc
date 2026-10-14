# syntax=docker/dockerfile:1.7

# Opt-in extension dependencies at build time (space-separated directory names).
# Example: docker build --build-arg PLAYER_ONE_EXTENSIONS="diagnostics-otel matrix" .
#
# Multi-stage build produces a minimal runtime image without build tools,
# source code, or Bun. Works with Docker, Buildx, and Podman.
# The ext-deps stage extracts only the package.json files we need from
# extensions/, so the main build layer is not invalidated by unrelated
# extension source changes.
#
# Two runtime variants:
#   Default (bookworm):      docker build .
#   Slim (bookworm-slim):    docker build --build-arg PLAYER_ONE_VARIANT=slim .
# 1.2 flip (2026-09-02): the PLAYER_ONE_* build args are canonical; each legacy
# PLAYER_ONE_* arg is declared beside its pair and keeps working for the compat
# window (operator ruling 2026-09-01). The legacy arg carries the default; the
# Player One arg defaults to the legacy value, so either --build-arg works and the
# Player One one wins when both are passed.
ARG PLAYER_ONE_EXTENSIONS=""
ARG PLAYER_ONE_EXTENSIONS=${PLAYER_ONE_EXTENSIONS}
ARG PLAYER_ONE_VARIANT=default
ARG PLAYER_ONE_VARIANT=${PLAYER_ONE_VARIANT}
ARG PLAYER_ONE_DOCKER_APT_UPGRADE=1
ARG PLAYER_ONE_DOCKER_APT_UPGRADE=${PLAYER_ONE_DOCKER_APT_UPGRADE}
ARG PLAYER_ONE_NODE_BOOKWORM_IMAGE="node:24-bookworm@sha256:3a09aa6354567619221ef6c45a5051b671f953f0a1924d1f819ffb236e520e6b"
ARG PLAYER_ONE_NODE_BOOKWORM_IMAGE=${PLAYER_ONE_NODE_BOOKWORM_IMAGE}
ARG PLAYER_ONE_NODE_BOOKWORM_DIGEST="sha256:3a09aa6354567619221ef6c45a5051b671f953f0a1924d1f819ffb236e520e6b"
ARG PLAYER_ONE_NODE_BOOKWORM_DIGEST=${PLAYER_ONE_NODE_BOOKWORM_DIGEST}
ARG PLAYER_ONE_NODE_BOOKWORM_SLIM_IMAGE="node:24-bookworm-slim@sha256:e8e2e91b1378f83c5b2dd15f0247f34110e2fe895f6ca7719dbb780f929368eb"
ARG PLAYER_ONE_NODE_BOOKWORM_SLIM_IMAGE=${PLAYER_ONE_NODE_BOOKWORM_SLIM_IMAGE}
ARG PLAYER_ONE_NODE_BOOKWORM_SLIM_DIGEST="sha256:e8e2e91b1378f83c5b2dd15f0247f34110e2fe895f6ca7719dbb780f929368eb"
ARG PLAYER_ONE_NODE_BOOKWORM_SLIM_DIGEST=${PLAYER_ONE_NODE_BOOKWORM_SLIM_DIGEST}

# Base images are pinned to SHA256 digests for reproducible builds.
# Trade-off: digests must be updated manually when upstream tags move.
# To update, run: docker buildx imagetools inspect node:24-bookworm (or podman)
# and replace the digest below with the current multi-arch manifest list entry.

FROM ${PLAYER_ONE_NODE_BOOKWORM_IMAGE} AS ext-deps
ARG PLAYER_ONE_EXTENSIONS
COPY extensions /tmp/extensions
# Copy package.json for opted-in extensions so pnpm resolves their deps.
RUN mkdir -p /out && \
    for ext in $PLAYER_ONE_EXTENSIONS; do \
      if [ -f "/tmp/extensions/$ext/package.json" ]; then \
        mkdir -p "/out/$ext" && \
        cp "/tmp/extensions/$ext/package.json" "/out/$ext/package.json"; \
      fi; \
    done

# ── Stage 2: Build ──────────────────────────────────────────────
FROM ${PLAYER_ONE_NODE_BOOKWORM_IMAGE} AS build

# Install Bun (required for build scripts). Retry the whole bootstrap flow to
# tolerate transient 5xx failures from bun.sh/GitHub during CI image builds.
RUN set -eux; \
    for attempt in 1 2 3 4 5; do \
      if curl --retry 5 --retry-all-errors --retry-delay 2 -fsSL https://bun.sh/install | bash; then \
        break; \
      fi; \
      if [ "$attempt" -eq 5 ]; then \
        exit 1; \
      fi; \
      sleep $((attempt * 2)); \
    done
ENV PATH="/root/.bun/bin:${PATH}"
# Build tooling honors the DO_NOT_TRACK convention (Bun crash reports etc.);
# keep build-time telemetry off.
ENV DO_NOT_TRACK=1

RUN corepack enable

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY patches ./patches
COPY scripts/apply-pi-coding-agent-patch.mjs scripts/patch-pi-ai-oauth-urls.mjs ./scripts/

COPY --from=ext-deps /out/ ./extensions/

# Reduce OOM risk on low-memory hosts during dependency installation.
# Docker builds on small VMs may otherwise fail with "Killed" (exit 137).
RUN --mount=type=cache,id=player-one-pnpm-store,target=/root/.local/share/pnpm/store,sharing=locked \
    NODE_OPTIONS=--max-old-space-size=2048 pnpm install --frozen-lockfile

COPY . .

# Normalize extension paths now so runtime COPY preserves safe modes
# without adding a second full extensions layer.
RUN for dir in /app/extensions /app/.agent /app/.agents; do \
      if [ -d "$dir" ]; then \
        find "$dir" -type d -exec chmod 755 {} +; \
        find "$dir" -type f -exec chmod 644 {} +; \
      fi; \
    done

RUN pnpm build:docker

# Prune dev dependencies and strip build-only metadata before copying
# runtime assets into the final image.
FROM build AS runtime-assets
RUN CI=true pnpm prune --prod && \
    find dist -type f \( -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.map' \) -delete

# ── Runtime base images ─────────────────────────────────────────
FROM ${PLAYER_ONE_NODE_BOOKWORM_IMAGE} AS base-default
ARG PLAYER_ONE_NODE_BOOKWORM_DIGEST
LABEL org.opencontainers.image.base.name="docker.io/library/node:24-bookworm" \
  org.opencontainers.image.base.digest="${PLAYER_ONE_NODE_BOOKWORM_DIGEST}"

FROM ${PLAYER_ONE_NODE_BOOKWORM_SLIM_IMAGE} AS base-slim
ARG PLAYER_ONE_NODE_BOOKWORM_SLIM_DIGEST
LABEL org.opencontainers.image.base.name="docker.io/library/node:24-bookworm-slim" \
  org.opencontainers.image.base.digest="${PLAYER_ONE_NODE_BOOKWORM_SLIM_DIGEST}"

# ── Stage 3: Runtime ────────────────────────────────────────────
FROM base-${PLAYER_ONE_VARIANT}
ARG PLAYER_ONE_VARIANT
ARG PLAYER_ONE_DOCKER_APT_UPGRADE

# OCI base-image metadata for downstream image consumers.
# If you change these annotations, also update:
# - docs/install/docker.md ("Base image metadata" section)
# - https://docs.openclaw.ai/install/docker
LABEL org.opencontainers.image.source="https://github.com/openclaw/openclaw" \
  org.opencontainers.image.url="https://openclaw.ai" \
  org.opencontainers.image.documentation="https://docs.openclaw.ai/install/docker" \
  org.opencontainers.image.licenses="MIT" \
  org.opencontainers.image.title="Player One" \
  org.opencontainers.image.description="Player One gateway and CLI runtime container image"

WORKDIR /app

# Install system utilities present in bookworm but missing in bookworm-slim.
# On the full bookworm image these are already installed (apt-get is a no-op).
# Smoke workflows can opt out of distro upgrades to cut repeated CI time while
# keeping the default runtime image behavior unchanged.
RUN --mount=type=cache,id=player-one-bookworm-apt-cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=player-one-bookworm-apt-lists,target=/var/lib/apt,sharing=locked \
    apt-get update && \
    if [ "${PLAYER_ONE_DOCKER_APT_UPGRADE}" != "0" ]; then \
      DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends; \
    fi && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      procps hostname curl git lsof openssl

RUN chown node:node /app

COPY --from=runtime-assets --chown=node:node /app/dist ./dist
COPY --from=runtime-assets --chown=node:node /app/node_modules ./node_modules
COPY --from=runtime-assets --chown=node:node /app/package.json .
COPY --from=runtime-assets --chown=node:node /app/1p.mjs .
COPY --from=runtime-assets --chown=node:node /app/1p.mjs .
COPY --from=runtime-assets --chown=node:node /app/extensions ./extensions

# In npm-installed Docker images, prefer the copied source extension tree for
# bundled discovery so package metadata that points at source entries stays valid.
# DELIBERATELY the legacy spelling (1.2 flip): an image-baked EASY_* default
# would outrank a chart-set legacy override under the Player One-wins mapping in
# start.sh. On the legacy name the chart's env override collides with this ENV
# by NAME and wins, and the mapping block then carries the winner to both
# spellings. Flips to the Player One spelling only with the infra chart migration.
ENV PLAYER_ONE_BUNDLED_PLUGINS_DIR=/app/extensions

# Keep pnpm available in the runtime image for container-local workflows.
# Use a shared Corepack home so the non-root `node` user does not need a
# first-run network fetch when invoking pnpm.
ENV COREPACK_HOME=/usr/local/share/corepack
RUN install -d -m 0755 "$COREPACK_HOME" && \
    corepack enable && \
    for attempt in 1 2 3 4 5; do \
      if corepack prepare "$(node -p "require('./package.json').packageManager")" --activate; then \
        break; \
      fi; \
      if [ "$attempt" -eq 5 ]; then \
        exit 1; \
      fi; \
      sleep $((attempt * 2)); \
    done && \
    chmod -R a+rX "$COREPACK_HOME"

# Install additional system packages needed by your skills or extensions.
# Example: docker build --build-arg PLAYER_ONE_DOCKER_APT_PACKAGES="python3 wget" .
ARG PLAYER_ONE_DOCKER_APT_PACKAGES=""
ARG PLAYER_ONE_DOCKER_APT_PACKAGES=${PLAYER_ONE_DOCKER_APT_PACKAGES}
RUN --mount=type=cache,id=player-one-bookworm-apt-cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=player-one-bookworm-apt-lists,target=/var/lib/apt,sharing=locked \
    if [ -n "$PLAYER_ONE_DOCKER_APT_PACKAGES" ]; then \
      apt-get update && \
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $PLAYER_ONE_DOCKER_APT_PACKAGES; \
    fi

# Optionally install Chromium and the human-assisted browser stack.
# Build with: docker build --build-arg PLAYER_ONE_INSTALL_BROWSER=1 ...
# Adds ~300MB but eliminates the 60-90s Playwright install on every container start.
# Must run after node_modules COPY so playwright-core is available.
ARG PLAYER_ONE_INSTALL_BROWSER=""
ARG PLAYER_ONE_INSTALL_BROWSER=${PLAYER_ONE_INSTALL_BROWSER}
RUN --mount=type=cache,id=player-one-bookworm-apt-cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=player-one-bookworm-apt-lists,target=/var/lib/apt,sharing=locked \
    if [ -n "$PLAYER_ONE_INSTALL_BROWSER" ]; then \
      apt-get update && \
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        novnc openbox tigervnc-standalone-server tigervnc-tools websockify \
        wmctrl x11-xserver-utils && \
      mkdir -p /home/node/.cache/ms-playwright && \
      PLAYWRIGHT_BROWSERS_PATH=/home/node/.cache/ms-playwright \
      node /app/node_modules/playwright-core/cli.js install --with-deps chromium && \
      chown -R node:node /home/node/.cache/ms-playwright; \
    fi

# Optionally install Docker CLI for sandbox container management.
# Build with: docker build --build-arg PLAYER_ONE_INSTALL_DOCKER_CLI=1 ...
# Adds ~50MB. Only the CLI is installed — no Docker daemon.
# Required for agents.defaults.sandbox to function in Docker deployments.
ARG PLAYER_ONE_INSTALL_DOCKER_CLI=""
ARG PLAYER_ONE_INSTALL_DOCKER_CLI=${PLAYER_ONE_INSTALL_DOCKER_CLI}
ARG PLAYER_ONE_DOCKER_GPG_FINGERPRINT="9DC858229FC7DD38854AE2D88D81803C0EBFCD88"
ARG PLAYER_ONE_DOCKER_GPG_FINGERPRINT=${PLAYER_ONE_DOCKER_GPG_FINGERPRINT}
RUN --mount=type=cache,id=player-one-bookworm-apt-cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,id=player-one-bookworm-apt-lists,target=/var/lib/apt,sharing=locked \
    if [ -n "$PLAYER_ONE_INSTALL_DOCKER_CLI" ]; then \
      apt-get update && \
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        ca-certificates curl gnupg && \
      install -m 0755 -d /etc/apt/keyrings && \
      # Verify Docker apt signing key fingerprint before trusting it as a root key.
      # Update PLAYER_ONE_DOCKER_GPG_FINGERPRINT when Docker rotates release keys.
      curl -fsSL https://download.docker.com/linux/debian/gpg -o /tmp/docker.gpg.asc && \
      expected_fingerprint="$(printf '%s' "$PLAYER_ONE_DOCKER_GPG_FINGERPRINT" | tr '[:lower:]' '[:upper:]' | tr -d '[:space:]')" && \
      actual_fingerprint="$(gpg --batch --show-keys --with-colons /tmp/docker.gpg.asc | awk -F: '$1 == "fpr" { print toupper($10); exit }')" && \
      if [ -z "$actual_fingerprint" ] || [ "$actual_fingerprint" != "$expected_fingerprint" ]; then \
        echo "ERROR: Docker apt key fingerprint mismatch (expected $expected_fingerprint, got ${actual_fingerprint:-<empty>})" >&2; \
        exit 1; \
      fi && \
      gpg --dearmor -o /etc/apt/keyrings/docker.gpg /tmp/docker.gpg.asc && \
      rm -f /tmp/docker.gpg.asc && \
      chmod a+r /etc/apt/keyrings/docker.gpg && \
      printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/debian bookworm stable\n' \
        "$(dpkg --print-architecture)" > /etc/apt/sources.list.d/docker.list && \
      apt-get update && \
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        docker-ce-cli docker-compose-plugin; \
    fi

# Expose the CLI binary without requiring npm global writes as non-root.
RUN ln -sf /app/1p.mjs /usr/local/bin/player-one \
 && ln -sf /app/1p.mjs /usr/local/bin/player-one \
 && chmod 755 /app/1p.mjs /app/1p.mjs

ENV NODE_ENV=production

# Security hardening: Run as non-root user
# The node:24-bookworm image includes a 'node' user (uid 1000)
# This reduces the attack surface by preventing container escape via root privileges
USER node

# Start gateway server with default config.
# Binds to loopback (127.0.0.1) by default for security.
#
# IMPORTANT: With Docker bridge networking (-p 18789:18789), loopback bind
# makes the gateway unreachable from the host. Either:
#   - Use --network host, OR
#   - Override --bind to "lan" (0.0.0.0) and set auth credentials
#
# Built-in probe endpoints for container health checks:
#   - GET /healthz (liveness) and GET /readyz (readiness)
#   - aliases: /health and /ready
# For external access from host/ingress, override bind to "lan" and set auth.
HEALTHCHECK --interval=3m --timeout=10s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:18789/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "1p.mjs", "gateway", "--allow-unconfigured"]
