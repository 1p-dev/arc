# syntax=docker/dockerfile:1
#
# The boot-matrix rehearsal image: the REAL runtime, built from source the way
# the shipped image builds it, on a PUBLIC base only.
#
# The production `Dockerfile` at the repository root pulls a private ghcr
# image (`vault-bin`). A development box has no pull rights for it (403), and
# BuildKit resolves every `FROM` in a Dockerfile before it prunes the graph, so
# `--target runtime-assets` against the production file fails on a machine that
# cannot reach it. CI exercises that stage at tag time. What this file reproduces is the half that decides whether an existing
# tenant boots: the `runtime-build` -> `runtime-assets` pair, verbatim, and a
# final stage carrying the same `/app` layout, the same boot-relevant ENV and
# the same `ops/deploy/start.sh` entry.
#
# Deliberately absent, and why each is irrelevant to a boot rehearsal:
#   - player-one-vault (private, prebuilt binary): start.sh degrades to a
#     warning when the broker is missing and the runtime boots without it.
#   - chromium / chrome-headless-shell / playwright, acpx, mcporter, uv: agent
#     runtime tooling, reached long after readiness.
#   - sshd + the sandbox agent runtime: start.sh warns and continues.
#   - `pnpm typecheck` inside the build: the lane ladder runs the host's
#     typecheck; repeating it here costs minutes and proves nothing about boot.
#
# Every other difference from the production image would be a defect in this
# harness. Keep the two files diffable.

ARG RUNTIME_NODE_IMAGE="node:24-bookworm@sha256:3a09aa6354567619221ef6c45a5051b671f953f0a1924d1f819ffb236e520e6b"
ARG BUILD_COMMIT=unknown
ARG BUILD_VERSION=0.0.0
ARG PLAYER_ONE_EXTENSIONS=""

# ============================================
# Stage 1: Player One extension deps (opt-in) -- verbatim from Dockerfile
# ============================================
FROM ${RUNTIME_NODE_IMAGE} AS ext-deps
ARG PLAYER_ONE_EXTENSIONS
COPY runtime/extensions /tmp/extensions
RUN mkdir -p /out && \
    for ext in $PLAYER_ONE_EXTENSIONS; do \
      if [ -f "/tmp/extensions/$ext/package.json" ]; then \
        mkdir -p "/out/$ext" && \
        cp "/tmp/extensions/$ext/package.json" "/out/$ext/package.json"; \
      fi; \
    done

# ============================================
# Stage 2: Build Player One from source -- verbatim from Dockerfile, minus typecheck
# ============================================
FROM ${RUNTIME_NODE_IMAGE} AS runtime-build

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
ENV DO_NOT_TRACK=1

RUN corepack enable

WORKDIR /app

COPY runtime/package.json runtime/pnpm-lock.yaml runtime/pnpm-workspace.yaml runtime/.npmrc ./
COPY runtime/patches ./patches
COPY runtime/scripts/apply-pi-coding-agent-patch.mjs runtime/scripts/patch-pi-ai-oauth-urls.mjs ./scripts/

COPY --from=ext-deps /out/ ./extensions/

RUN --mount=type=cache,id=runtime-pnpm-store,target=/root/.local/share/pnpm/store,sharing=locked \
    NODE_OPTIONS=--max-old-space-size=2048 pnpm install --frozen-lockfile

COPY runtime/ ./

# (No COPY for the sandbox provisioning CLI: `build:docker` below runs
# scripts/copy-sandbox-cli.ts, which now reads it from runtime/scripts, so
# `COPY runtime/ ./` above already supplies it. While the script lived outside
# the package this stage had to copy it in at the right relative position, and
# the line was missing here from 8ca1aaed8 until 2026-09-03, which failed every
# harness build in between.)

RUN for dir in /app/extensions /app/.agent /app/.agents; do \
      if [ -d "$dir" ]; then \
        find "$dir" -type d -exec chmod 755 {} +; \
        find "$dir" -type f -exec chmod 644 {} +; \
      fi; \
    done

ARG BUILD_VERSION
ARG BUILD_COMMIT
# Stamped BEFORE the build, as in the release Dockerfile: write-build-info.ts
# reads package.json, so a stamp that lands afterwards leaves
# dist/build-info.json reporting the sentinel 0.0.0.
RUN if [ -n "${BUILD_VERSION}" ] && [ "${BUILD_VERSION}" != "0.0.0" ]; then \
      BV="${BUILD_VERSION}"; \
    else \
      BV="0.0.0-dev.$(date -u +%Y%m%d%H%M)+$(echo "${BUILD_COMMIT}" | cut -c1-7)"; \
    fi \
    && BV="$BV" node -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json','utf8'));p.version=process.env.BV;fs.writeFileSync('package.json',JSON.stringify(p,null,2)+'\n');console.log('version stamped:',p.version)"

RUN GIT_COMMIT="${BUILD_COMMIT}" pnpm build:docker

# ============================================
# Stage 3: runtime-assets -- verbatim from Dockerfile
# ============================================
FROM runtime-build AS runtime-assets
RUN CI=true pnpm prune --prod && \
    find dist -type f \( -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.map' \) -delete && \
    node -e 'import("@parcel/watcher").then((m) => { const api = m.default ?? m; if (typeof api.subscribe !== "function" || typeof api.getEventsSince !== "function" || typeof api.writeSnapshot !== "function") { console.error("parcel-watcher native binding missing"); process.exit(1); } console.log("parcel-watcher native ok"); })'

# ============================================
# Stage 4: the bootable rehearsal runtime
# ============================================
FROM ${RUNTIME_NODE_IMAGE} AS boot-matrix-runtime

WORKDIR /app
RUN chown node:node /app

# The subset of the production image's system layer that boot touches. `acl`
# and `util-linux` are named because start.sh calls setfacl and `su`.
RUN apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      acl procps hostname curl git lsof openssl util-linux passwd \
    && rm -rf /var/lib/apt/lists/*

# Player One runtime assets (compiled gateway + production node_modules).
COPY --from=runtime-assets --chown=node:node /app/node_modules ./node_modules
COPY --from=runtime-assets --chown=node:node /app/dist ./dist
COPY --from=runtime-assets --chown=node:node /app/package.json .
COPY --from=runtime-assets --chown=node:node /app/1p.mjs .
COPY --from=runtime-assets --chown=node:node /app/assets ./assets
RUN ln -s /app/dist/extensions /app/extensions \
    && ln -sf /app/1p.mjs /usr/local/bin/1p \
    && chmod 755 /app/1p.mjs

ENV PLAYER_ONE_BUNDLED_PLUGINS_DIR=/app/dist/extensions

# The flowdown runtime CLI. (No /app/team-orchestration: the plugin directory
# is retired. The pre-flight ships with the deploy files below and resolves
# `player-one/plugin-sdk/...` by self-reference through /app/package.json.)
COPY --chown=node:node flowdown/runtime /app/flowdown/runtime

# Deploy files (pre-flight setup + start script; ops/deploy/start.sh moves into
# deploy/ once flowdown T-293f6d0c476b merges).
COPY --chown=node:node deploy /app/deploy
COPY --chown=node:node ops/deploy/start.sh /app/deploy/start.sh
RUN chmod +x /app/deploy/start.sh

# An empty bundled-plugin root, so the BARE-METAL shape can point
# PLAYER_ONE_BUNDLED_PLUGIN_ROOT at a directory carrying no manifests. That is
# what a bare-metal host actually has (no /app at all), and it is the same
# fixture the shipped unit spec uses for its bare-metal case
# (runtime/src/gateway/player-one-rename-171-jump.test.ts).
RUN mkdir -p /opt/empty-app && chown node:node /opt/empty-app

ENV PLAYER_ONE_STATE_DIR=/data/state
# NODE_COMPILE_CACHE is deliberately NOT set, matching the production
# Dockerfile: pointing the V8 compile cache at the state volume cost ~9s of
# every boot reading it back over a network-backed disk, which is exactly the
# kind of thing this harness exists to measure. Setting it here would make the
# harness measure the placement production no longer ships. run.sh passes its
# own container-local -e NODE_COMPILE_CACHE for the runs that want a warm one.
ENV HOME=/home/node
ENV NODE_ENV=production
ENV MALLOC_ARENA_MAX=2
ENV MALLOC_TRIM_THRESHOLD_=131072
ENV MALLOC_MMAP_THRESHOLD_=131072
ENV DO_NOT_TRACK=1
ENV DISABLE_TELEMETRY=1
ENV DISABLE_ERROR_REPORTING=1
ENV PLAYER_ONE_TOOLS=/data/state/tools
ENV TOOLBOX_DIR=${PLAYER_ONE_TOOLS}
ENV NPM_CONFIG_PREFIX=${PLAYER_ONE_TOOLS}/npm
ENV NPM_CONFIG_CACHE=${PLAYER_ONE_TOOLS}/npm-cache
ENV PNPM_HOME=${PLAYER_ONE_TOOLS}/pnpm
ENV PATH="${PLAYER_ONE_TOOLS}/bin:${PLAYER_ONE_TOOLS}/npm/bin:${PNPM_HOME}/bin:${PNPM_HOME}:${PATH}"
ENV FLOWDOWN_CLI_PATH=/app/flowdown/runtime/cli/flowdown.mjs

RUN mkdir -p /app/node_modules/.cache/jiti \
    && chown -R node:node /app/node_modules/.cache

WORKDIR /app
EXPOSE 18789 18790
ENTRYPOINT []
CMD ["sh", "/app/deploy/start.sh"]
