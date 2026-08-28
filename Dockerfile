# Easy - Gateway Image
# EasyClaw (gateway runtime, built from source) + Plugin in one container
# UI is served separately (see Dockerfile.ui)
#
# Build:
#   docker build -t agency-agent-gateway:latest .
#
# The gateway runtime is compiled from easyclaw/ (our hard fork of OpenClaw,
# vendored into this repo -- see easyclaw/README.md). There is no external
# base-image dependency or commit pin any more: this Dockerfile builds
# everything from the working tree.
#
# LAYER-ORDER RULE (keeps warm builds fast): the final stage is ordered
#   static system installs -> lockfile-keyed npm ci -> volatile content.
# Anything that changes every release (easyclaw dist, plugin source,
# build args) must stay BELOW the static/lockfile layers, or the chain
# rule re-runs the expensive installs on every build.

# Claw binary image. CI overrides this with the claw-code submodule short-sha
# resolved at build time; the default below is the latest verified-good sha
# (the deployed submodule pointer, rebuilt 2026-07-18) so local builds and
# fallback contexts get a reproducible binary rather than a moving :latest tag.
# Bump alongside the claw-code submodule pointer.
# Published by .github/workflows/claw-code-build.yml.
ARG CLAW_SHA=3acb677d7026

# Static credential-broker artefact. Release CI always overrides this moving
# local-development default with the immutable tag emitted by
# easy-vault-build.yml. The gateway image copies only /easy-vault from the thin
# artefact image; no Go source, compiler or module cache enters the tenant image.
ARG EASY_VAULT_SHA=latest

# Git commit + release version for build-info stamping. CI passes the real
# values; local builds can pass --build-arg BUILD_COMMIT=$(git rev-parse
# --short HEAD). No .git in the build context.
ARG BUILD_COMMIT=unknown
ARG BUILD_VERSION=0.0.0

# Opt-in easyclaw extension dependencies at build time (space-separated
# directory names). Example: --build-arg OPENCLAW_EXTENSIONS="matrix"
ARG OPENCLAW_EXTENSIONS=""

# Node base image pinned to a SHA256 digest for reproducible builds.
# To update: docker buildx imagetools inspect node:24-bookworm and replace.
ARG EASYCLAW_NODE_IMAGE="node:24-bookworm@sha256:3a09aa6354567619221ef6c45a5051b671f953f0a1924d1f819ffb236e520e6b"

# Claw binary as a NAMED STAGE. BuildKit no longer allows a variable directly in
# `COPY --from=<image:${VAR}>` ("variable expansion is not supported for --from").
# The supported form is a FROM using the global ARG + a stage name, then
# `COPY --from=claw-bin` below. See the final stage.
FROM ghcr.io/agency-agent/claw-bin:${CLAW_SHA} AS claw-bin

# easy-vault follows the same prebuilt-binary pattern as claw. The dedicated
# workflow publishes one scratch image per source commit.
FROM ghcr.io/agency-agent/easy-vault-bin:${EASY_VAULT_SHA} AS easy-vault-bin

# ============================================
# Stage 1: EasyClaw extension deps (opt-in)
# ============================================
# Extracts only the package.json files of opted-in extensions so the main
# build layer is not invalidated by unrelated extension source changes.
FROM ${EASYCLAW_NODE_IMAGE} AS ext-deps
ARG OPENCLAW_EXTENSIONS
COPY easyclaw/extensions /tmp/extensions
RUN mkdir -p /out && \
    for ext in $OPENCLAW_EXTENSIONS; do \
      if [ -f "/tmp/extensions/$ext/package.json" ]; then \
        mkdir -p "/out/$ext" && \
        cp "/tmp/extensions/$ext/package.json" "/out/$ext/package.json"; \
      fi; \
    done

# ============================================
# Stage 2: Build EasyClaw from source
# ============================================
FROM ${EASYCLAW_NODE_IMAGE} AS easyclaw-build

# Install Bun (required by easyclaw build scripts). Retry the bootstrap to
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
# Build tooling honours the DO_NOT_TRACK convention (Bun crash reports etc.);
# keep build-time telemetry off.
ENV DO_NOT_TRACK=1

RUN corepack enable

WORKDIR /app

COPY easyclaw/package.json easyclaw/pnpm-lock.yaml easyclaw/pnpm-workspace.yaml easyclaw/.npmrc ./
COPY easyclaw/patches ./patches
COPY easyclaw/scripts/apply-pi-coding-agent-patch.mjs easyclaw/scripts/patch-pi-ai-oauth-urls.mjs ./scripts/

COPY --from=ext-deps /out/ ./extensions/

# Reduce OOM risk on low-memory hosts during dependency installation.
RUN --mount=type=cache,id=easyclaw-pnpm-store,target=/root/.local/share/pnpm/store,sharing=locked \
    NODE_OPTIONS=--max-old-space-size=2048 pnpm install --frozen-lockfile

COPY easyclaw/ ./

# Normalize extension paths now so runtime COPY preserves safe modes
# without adding a second full extensions layer.
RUN for dir in /app/extensions /app/.agent /app/.agents; do \
      if [ -d "$dir" ]; then \
        find "$dir" -type d -exec chmod 755 {} +; \
        find "$dir" -type f -exec chmod 644 {} +; \
      fi; \
    done

# A2UI bundle may fail under QEMU cross-compilation (e.g. building amd64
# on Apple Silicon). CI builds natively per-arch so this is a no-op there.
# Stub it so local cross-arch builds still succeed.
RUN pnpm canvas:a2ui:bundle || \
    (echo "A2UI bundle: creating stub (non-fatal)" && \
     mkdir -p src/canvas-host/a2ui && \
     echo "/* A2UI bundle unavailable in this build */" > src/canvas-host/a2ui/a2ui.bundle.js && \
     echo "stub" > src/canvas-host/a2ui/.bundle.hash && \
     rm -rf vendor/a2ui apps/shared/OpenClawKit/Tools/CanvasA2UI)
ARG BUILD_COMMIT
RUN pnpm typecheck \
    && GIT_COMMIT="${BUILD_COMMIT}" pnpm build:docker

# Stamp the PLATFORM version over the sentinel version, matching how the
# plugin/UI are versioned. CI passes BUILD_VERSION (the release tag), which
# is stamped as-is; non-CI image builds (BUILD_VERSION=0.0.0) get a build-time
# dev stamp where the commit hash is the only build identity. The commit is
# always recorded separately in dist/build-info.json and the image labels.
ARG BUILD_VERSION
ARG BUILD_COMMIT
RUN if [ -n "${BUILD_VERSION}" ] && [ "${BUILD_VERSION}" != "0.0.0" ]; then \
      BV="${BUILD_VERSION}"; \
    else \
      BV="0.0.0-dev.$(date -u +%Y%m%d%H%M)+$(echo "${BUILD_COMMIT}" | cut -c1-7)"; \
    fi \
    && BV="$BV" node -e "const fs=require('fs');const p=JSON.parse(fs.readFileSync('package.json','utf8'));p.version=process.env.BV;fs.writeFileSync('package.json',JSON.stringify(p,null,2)+'\n');console.log('version stamped:',p.version)"

# Prune dev dependencies and strip build-only metadata before copying
# runtime assets into the final image.
FROM easyclaw-build AS runtime-assets
RUN CI=true pnpm prune --prod && \
    find dist -type f \( -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' -o -name '*.map' \) -delete

# ============================================
# Stage 2b: Email channel plugin (ISOLATED build)
# ============================================
# email's package.json declares `openclaw` (the whole ~2.5GB gateway) as a
# devDependency. Installing it inline in the final stage baked a ~2.5GB dev layer
# that `npm prune --omit=dev` could NOT reclaim (a later layer cannot shrink an
# earlier one), bloating the runtime image. The bundle externalises openclaw
# (esbuild `external`) and there is no tsc step, so openclaw is only ever
# installed-then-discarded. Build it here; COPY only the pruned prod result.
FROM ${EASYCLAW_NODE_IMAGE} AS email-build
WORKDIR /email
COPY services/email-channel/package.json services/email-channel/package-lock.json ./
RUN --mount=type=cache,id=npm-cache,target=/root/.npm NODE_ENV=development npm ci
COPY services/email-channel/ ./
RUN node scripts/build.mjs \
    && rm -rf src/ index.ts test/ scripts/ docs/ tsconfig.json vitest.config.ts zod-repro*.mjs \
    && sed -i 's|"entry": "index.ts"|"entry": "dist/index.js"|' openclaw.plugin.json \
    && sed -i 's|"./index.ts"|"./dist/index.js"|g' package.json \
    && npm prune --omit=dev

# ============================================
# Stage 3: Final Runtime
# ============================================
FROM ${EASYCLAW_NODE_IMAGE} AS document-runtime

WORKDIR /app
RUN chown node:node /app

# ── Static system layers (cacheable across releases) ────────────────

# Base runtime utilities (previously provided by the openclaw base image).
RUN apt-get update && \
    DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends && \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      procps hostname curl git lsof openssl util-linux \
    && rm -rf /var/lib/apt/lists/*

# Keep the broker, gateway and agent principals as separate operating-system
# identities. Only the broker and gateway join easy-vault-control; runtime
# principals reach the data socket without receiving control-plane access.
RUN groupadd --system easy-vault \
    && groupadd --system easy-vault-control \
    && useradd --system --gid easy-vault --groups easy-vault-control \
      --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin easy-vault \
    && usermod --append --groups easy-vault-control node

# Persistent tool installs are SHARED. Agents run their gateway commands as their own
# Linux user, so a node-owned tool tree makes `npm i -g`, `pip install` or a binary
# dropped in bin/ fail with EACCES for every agent -- which defeats the point of a
# persistent tool directory (#300). easy-tools is the narrow grant that fixes it:
# membership buys write access to $EASY_TOOLS and nothing else, and it stays disjoint
# from easy-vault-control, so a principal still cannot reach the control plane.
# The GID is PINNED. The tool tree lives on the PVC and stores numeric GIDs, so a
# system-allocated GID could land differently after an image change and orphan every
# installed file. 1900 is clear of the sandbox (20000-20999), sandbox workspace group
# (21000-21999) and runtime principal (22000-29999) ranges.
RUN groupadd -g 1900 easy-tools \
    && usermod --append --groups easy-tools node

# Install agent toolbox + Playwright system dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    # Playwright/Chromium deps
    libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libxkbcommon0 \
    libatspi2.0-0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 \
    libgbm1 libasound2 libdbus-1-3 \
    # Human-assisted browser login. TigerVNC provides remote desktop resizing;
    # Openbox keeps Chromium maximised as the viewer changes size. VNC and
    # noVNC listen on loopback; the gateway carries them through the existing
    # HTTPS/WebSocket route.
    tigervnc-standalone-server tigervnc-tools novnc websockify \
    openbox wmctrl x11-xserver-utils \
    # Media processing
    ffmpeg \
    # PDF extraction, validation, transformation and OCR
    poppler-utils qpdf ocrmypdf tesseract-ocr tesseract-ocr-eng img2pdf \
    # Office/PDF rendering and document conversion
    libreoffice-impress libreoffice-draw pandoc weasyprint imagemagick \
    # Broad, metrically compatible font coverage for customer documents
    fontconfig fonts-dejavu-core fonts-liberation2 \
    fonts-crosextra-carlito fonts-crosextra-caladea \
    fonts-noto-core fonts-noto-cjk fonts-noto-color-emoji \
    # Diagram generation from dot/mermaid
    graphviz \
    # Data wrangling
    jq sqlite3 \
    # Archive/compression
    zip unzip \
    # Network/sync
    rsync rclone \
    # Python 3, package managers, and the conventional `python` command.
    # pipx installs land on the PVC via PIPX_HOME/PIPX_BIN_DIR (set below), so
    # tools installed with it survive restarts; the pipx binary itself is baked
    # into the image here, before the EASY_TOOLS redirect.
    python3-pip python3-venv pipx python-is-python3 \
    && rm -rf /var/lib/apt/lists/*

# Deterministic document runtime. Package manifests are copied before source so
# dependency layers remain cached when only the helpers or smoke fixtures change.
# Python runs in an isolated venv; runtime customer packages in /data/state/tools
# cannot shadow these pinned document dependencies. This named stage is also the
# exact image-level test target used before a full gateway build.
COPY services/easy-docs/package.json services/easy-docs/package-lock.json services/easy-docs/requirements.txt /opt/easy-docs/
RUN --mount=type=cache,id=easy-docs-npm-cache,target=/root/.npm \
    cd /opt/easy-docs && npm ci --omit=dev
RUN python3 -m venv /opt/easy-docs/.venv \
    && /opt/easy-docs/.venv/bin/pip install --no-cache-dir -r /opt/easy-docs/requirements.txt
COPY services/easy-docs /opt/easy-docs
RUN chmod 755 /opt/easy-docs/cli.mjs /opt/easy-docs/pdf_ops.py /opt/easy-docs/bin/* /opt/easy-docs/test/*.py /opt/easy-docs/test/*.mjs \
    && ln -sf /opt/easy-docs/bin/easy-docs /usr/local/bin/easy-docs \
    && ln -sf /opt/easy-docs/bin/markitdown /usr/local/bin/markitdown \
    && easy-docs doctor --json \
    && node /opt/easy-docs/test/smoke.mjs

# The gateway runtime inherits the exact smoke-tested document stage.
FROM document-runtime AS final-runtime

# Pin both browser automation distributions so image rebuilds stay reproducible.
ARG CHROME_HEADLESS_SHELL_VERSION="151.0.7922.47"
ARG PLAYWRIGHT_CORE_VERSION="1.61.1"
RUN curl -fsSL "https://storage.googleapis.com/chrome-for-testing-public/${CHROME_HEADLESS_SHELL_VERSION}/linux64/chrome-headless-shell-linux64.zip" -o /tmp/chrome-headless-shell.zip \
    && unzip -q /tmp/chrome-headless-shell.zip -d /opt \
    && mv /opt/chrome-headless-shell-linux64 /opt/chrome-headless-shell \
    && ln -s /opt/chrome-headless-shell/chrome-headless-shell /usr/local/bin/chrome-headless-shell \
    && rm /tmp/chrome-headless-shell.zip \
    && echo "Chrome Headless Shell ${CHROME_HEADLESS_SHELL_VERSION} installed"
ENV PLAYWRIGHT_BROWSERS_PATH=/home/node/.cache/ms-playwright
RUN npm install -g "playwright-core@${PLAYWRIGHT_CORE_VERSION}" \
    && playwright-core install chromium \
    && chown -R node:node /home/node/.cache \
    && CHROMIUM_PATH=$(find /home/node/.cache/ms-playwright -name "chrome" -path "*/chrome-linux64/*" | head -1) \
    && ln -sf "$CHROMIUM_PATH" /usr/bin/chromium

# Install acpx -- the single ACP runtime backend that drives every coding harness
# (Claude Code, Codex, Gemini, ...). The PRIMARY copy is plugin-local: the easyclaw
# build stages acpx into dist/extensions/acpx/node_modules at build time
# (stageRuntimeDependencies in extensions/acpx/package.json, version pinned by its
# dependencies.acpx entry -- the single source of truth), so the runtime ensure step
# no-ops with no registry egress. This global copy is a PATH-visible fallback for
# user shells and harness setup flows: baked HERE, BEFORE the EASY_TOOLS npm-prefix
# redirect below, so it survives the redirect and needs no sudo. The per-harness
# CLIs (claude / codex / gemini) are NOT baked -- the <harness>-setup skills install
# them ON DEMAND into the persistent /data/state/tools area (so users bring their
# own, on their own subscription). Keep this version aligned with the
# extensions/acpx dependencies.acpx pin. See plugin/skills + acp-router.
RUN npm install -g acpx@0.12.1 && npm cache clean --force

# Install mcporter (MCP CLI) so agents can call MCP servers like Context7 over
# HTTP with no first-run install or PATH/hash flakiness. Baked into /usr/local
# HERE, BEFORE the EASY_TOOLS npm-prefix redirect below (~line 439): an install
# after that point lands under /data/state, which the PVC mounts over at runtime
# and hides. Usage lives in the `context7` and `mcporter` skills.
RUN npm install -g mcporter && npm cache clean --force

# Install uv (Astral) for optional specialist tools. Copied from the official
# image so it is always present. The essential PDF/PowerPoint stack is baked
# below; uv installs are redirected onto the persistent tools area via the UV_*
# env so customer-added tools survive restarts and image rolls.
COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /usr/local/bin/

# ── Local agent runtime ─────────────────────────────────────────────
# Supports per-agent Linux users with their own SSH keys and workspaces,
# plus shared workspaces via Linux groups. Ordinary runtime principals reuse
# the same local SSH and ACL boundary. See
# planning/sandbox-agent-runtime/README.md for the design, and
# plugin/skills/sandbox-admin/SKILL.md for the main-agent surface.
RUN apt-get update && apt-get install -y --no-install-recommends \
    acl bash coreutils diffutils findutils libc-bin mawk \
    openssh-client openssh-server passwd procps sudo util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /run/sshd /var/sandbox/shares /etc/ssh/authorized_keys \
    && chmod 755 /var/sandbox /etc/ssh/authorized_keys \
    && ssh-keygen -A

# sshd listens on loopback only -- agents are gateway-internal, not exposed.
# NOTE: no `Include` line here. This file lives INSIDE /etc/ssh/sshd_config.d/,
# which the main /etc/ssh/sshd_config already includes -- adding a self-include
# makes sshd fail at startup with "Too many recursive configuration includes"
# and sandbox agents become unreachable (the drop-in is loaded twice).
RUN printf 'ListenAddress 127.0.0.1\nPasswordAuthentication no\nPermitRootLogin no\nUsePAM no\n' \
    > /etc/ssh/sshd_config.d/50-sandbox.conf

# Create data directories (including persistent toolbox)
RUN mkdir -p /data/state /data/tools/bin /data/tools/pip /data/tools/npm \
    /home/node/.openclaw/jobs \
    && chown -R node:node /data /home/node/.openclaw \
    && chmod 700 /home/node

# Keep pnpm available in the runtime image for container-local workflows.
# Shared Corepack home so the non-root `node` user does not need a first-run
# network fetch when invoking pnpm. The packageManager pin is read from the
# CHECKED-IN easyclaw/package.json (build context), NOT the stamped runtime
# copy -- so this layer stays cached across releases.
ENV COREPACK_HOME=/usr/local/share/corepack
COPY easyclaw/package.json /tmp/easyclaw-package.json
RUN install -d -m 0755 "$COREPACK_HOME" && \
    corepack enable && \
    for attempt in 1 2 3 4 5; do \
      if corepack prepare "$(node -p "require('/tmp/easyclaw-package.json').packageManager")" --activate; then \
        break; \
      fi; \
      if [ "$attempt" -eq 5 ]; then \
        exit 1; \
      fi; \
      sleep $((attempt * 2)); \
    done && \
    chmod -R a+rX "$COREPACK_HOME" && \
    rm /tmp/easyclaw-package.json

# Install claw CLI from the claw-code submodule. Built and published by
# .github/workflows/claw-code-build.yml as ghcr.io/agency-agent/claw-bin:<sha>.
# Pinned via the CLAW_SHA build arg at the top of this file; pulled in as the
# `claw-bin` named stage (BuildKit forbids a variable in --from directly).
COPY --from=claw-bin /claw /usr/local/bin/claw
RUN chmod +x /usr/local/bin/claw

# claw-stream wrapper -- runs claw and tails its session JSONL into stdout
# as live milestones; cli_mirror invokes it. See scripts/claw-stream.sh.
COPY scripts/claw-stream.sh /usr/local/bin/claw-stream
RUN chmod +x /usr/local/bin/claw-stream

# Root-owned principal provisioning helpers. The gateway invokes only these
# exact paths through passwordless sudo; agent processes never receive either
# grant.
COPY plugin/scripts/sandbox-agent.sh /usr/local/bin/sandbox-agent
COPY plugin/scripts/runtime-principal.sh /usr/local/bin/runtime-principal
RUN chmod 0755 /usr/local/bin/sandbox-agent /usr/local/bin/runtime-principal \
    && chown root:root /usr/local/bin/sandbox-agent /usr/local/bin/runtime-principal

# Gateway-user elevation: the gateway runs as `node` (see start.sh) and shells
# out to `sudo -n sandbox-agent ...` to provision jailed agents (create the
# oc-<id> Linux user, ssh keys, sshd drop-in). Without this NOPASSWD grant the
# very first sandboxed-agent create fails with "sudo: a password is required"
# and the operator is left with a cryptic mid-provision error (2026-07-03,
# tenant 1a2b3c4e). Mirrors the bare-metal deploy's per-gateway-user rule and
# the CLI's own `admin enable` sudoers shape (planning/sandbox-agent-runtime).
# Scoped to this one root-owned binary; sandboxed agents run as separate uids
# and never receive this grant.
RUN printf 'node ALL=(root) NOPASSWD: /usr/local/bin/sandbox-agent\n' \
      > /etc/sudoers.d/51-sandbox-gateway \
    && chmod 0440 /etc/sudoers.d/51-sandbox-gateway \
    && chown root:root /etc/sudoers.d/51-sandbox-gateway \
    && visudo -cf /etc/sudoers.d/51-sandbox-gateway

# Ordinary runtime identity provisioning has a separate sudoers entry so the
# exact capability is easy to audit and revoke independently. One stanza, no
# Defaults: sudo-rs rejects closefrom_override and the gateway never passes -C.
RUN printf 'node ALL=(root) NOPASSWD: /usr/local/bin/runtime-principal\n' \
      > /etc/sudoers.d/52-runtime-principal-gateway \
    && chmod 0440 /etc/sudoers.d/52-runtime-principal-gateway \
    && chown root:root /etc/sudoers.d/52-runtime-principal-gateway \
    && visudo -cf /etc/sudoers.d/52-runtime-principal-gateway

# Fail the image build if a helper dependency or the base SSH policy is absent.
# runtime-principal validates each per-user drop-in again before reloading sshd.
RUN for command_name in \
      awk bash cmp cut dirname env find flock getent groupadd id install mktemp \
      pkill readlink rm ssh ssh-keygen ssh-keyscan sshd setfacl stat sudo useradd usermod; do \
      command -v "$command_name" >/dev/null || exit 1; \
    done \
    && test -x /usr/local/bin/runtime-principal \
    && /usr/sbin/sshd -t

# ── Lockfile-keyed dependency installs ───────────────────────────────
# npm ci layers keyed ONLY on package.json + lockfile, so source changes
# (every release) don't reinstall the dep trees.
COPY --chown=node:node plugin/package.json plugin/package-lock.json /app/team-orchestration/
RUN --mount=type=cache,id=npm-cache,target=/root/.npm cd /app/team-orchestration && NODE_ENV=development npm ci
# (email channel is built in the isolated `email-build` stage above, so its
#  ~2.5GB `openclaw` devDep never lands in a runtime-image layer.)

# ── Volatile content (changes every release; keep LAST) ─────────────

# EasyClaw runtime assets (compiled gateway + production node_modules).
# Extensions ship COMPILED inside dist/extensions (built JS + staged runtime
# node_modules) -- the TypeScript source tree is not copied into the image,
# so the plugin loader never compiles TS at runtime and no jiti warm-up is
# needed. A compat symlink keeps any tenant config referencing
# /app/extensions/<id> resolving into the compiled tree.
# (the node_modules layer is content-addressed: it re-uses cache unless
# the lockfile actually changed.)
COPY --from=runtime-assets --chown=node:node /app/node_modules ./node_modules
COPY --from=runtime-assets --chown=node:node /app/dist ./dist
COPY --from=runtime-assets --chown=node:node /app/package.json .
COPY --from=runtime-assets --chown=node:node /app/openclaw.mjs .
RUN ln -s /app/dist/extensions /app/extensions \
    && ln -sf /app/openclaw.mjs /usr/local/bin/openclaw \
    && chmod 755 /app/openclaw.mjs

ENV OPENCLAW_BUNDLED_PLUGINS_DIR=/app/dist/extensions

# Copy plugin (directory name must match manifest id). node_modules was
# installed in the lockfile-keyed layer above; this COPY merges source over
# it (plugin/node_modules is excluded from the context by .dockerignore).
COPY --chown=node:node plugin /app/team-orchestration
# Flowdown linter lib. Shipped to TWO places because two builds need it at
# different relative paths (the repo keeps flowdown/lib and flowdown/runtime as
# siblings; the Docker layout splits them):
#   - /app/flowdown/lib  — the main plugin bundle's flowdown-lint.ts resolves
#     `../../flowdown/lib` from /app/team-orchestration/src/tools.
#   - /app/team-orchestration/flowdown/lib  — a SIBLING of .../flowdown/runtime,
#     so flowdown/runtime/lib/lint-entry.ts's `../../lib/{parser,pass1,format}.js`
#     resolves when build.mjs bundles the lint lib.
#
# The runtime now needs the same treatment, for the same reason and a third
# path. #584 made flowdown/runtime/js/entry-point-schema.mjs the one Entry
# Point validator, and plugin/src/runtime/flowRunsTool.ts reaches it with
# `../../../flowdown/runtime/js/…`, which from /app/team-orchestration/src/runtime
# resolves to **/app/flowdown/runtime/js/…** — a path nothing copied, so the
# v0.3.169 Gateway (Build) failed at esbuild with "Could not resolve". The
# other eleven out-of-package imports in plugin/src all reach flowdown/lib,
# which is why only this one broke.
COPY --chown=node:node flowdown/lib /app/flowdown/lib
COPY --chown=node:node flowdown/lib /app/team-orchestration/flowdown/lib
# Flowdown runtime CLI/SDK used by compiled flow artifacts and providers, and
# (at /app/flowdown/runtime) the Entry Point rule the plugin bundle imports.
COPY --chown=node:node flowdown/runtime /app/team-orchestration/flowdown/runtime
COPY --chown=node:node flowdown/runtime /app/flowdown/runtime
# Version-tagged release notes read by the main-update skill at runtime.
# Distinct from plugin/updates/ (the silent before_prompt_build channel).
COPY --chown=node:node ops/updates /app/team-orchestration/version-updates

# Build minified plugin bundle and remove source files. Keep prod-only
# node_modules: externalised deps (sharp, ws, ...) are NOT in the bundle and
# must be resolvable at runtime from the image's node_modules. Mirrors the
# email-plugin pattern below.
RUN cd /app/team-orchestration \
    && node scripts/build.mjs \
    && rm -rf src/ index.ts index.js prompts/ tsconfig.json \
    && echo 'const plugin = require("./dist/index.cjs"); module.exports = plugin;' > index.cjs \
    && sed -i 's/"entry": "index.ts"/"entry": "index.cjs"/' openclaw.plugin.json \
    && mkdir -p /app/easy-models \
    && cp -r extensions/easy-models/dist /app/easy-models/dist \
    && cp extensions/easy-models/openclaw.plugin.json /app/easy-models/openclaw.plugin.json \
    && sed 's/"index.ts"/"index.cjs"/' extensions/easy-models/package.json > /app/easy-models/package.json \
    && echo 'const plugin = require("./dist/index.cjs"); module.exports = plugin;' > /app/easy-models/index.cjs \
    && npm prune --omit=dev \
    && mkdir -p node_modules \
    && ln -sfn /app node_modules/openclaw
# The shim is .cjs (not .js): plugin/package.json says "type":"module", so an
# index.js shim parses as ESM and jiti's native path fails, dropping every
# transitive require of openclaw's ESM dist chunks into the babel transform
# (~30s + ~700MB on a cold k8s boot). A .cjs entry takes the loader's native
# require fast-path end to end. The node_modules/openclaw symlink makes bare
# "openclaw/plugin-sdk/*" specifiers resolve natively (parity with the
# bare-metal deploy scripts); easy-models' symlink below chains through it.

# easy-models sibling plugin (owns curated catalogues for
# anthropic/openai/openai-codex; team-orchestration's boot adds it to
# plugins.allow/entries automatically -- see ensure-easy-models-trust.ts).
# Staged COMPILED by the team-orchestration build step above (dist/index.cjs
# plus .cjs shim, no TS source), so the loader native-requires it and nothing
# compiles through jiti at boot -- as source it recompiled ~9 modules on every
# fresh pod. The symlink makes the bundle's externalised
# "openclaw/plugin-sdk/*" requires resolve, chaining through
# team-orchestration's node_modules/openclaw -> /app.
RUN mkdir -p /app/easy-models/node_modules \
    && ln -s /app/team-orchestration/node_modules/openclaw /app/easy-models/node_modules/openclaw

# Email channel: copy the prod-only, already-built result from the isolated
# `email-build` stage (its dev deps -- incl. the ~2.5GB `openclaw` devDep -- never
# reach this image). imapflow / mailparser / nodemailer stay external + retained as
# prod node_modules. The openclaw.plugin.json `entry` is repointed to dist/index.js
# IN THAT STAGE: a declared-but-missing entry drops the plugin SILENTLY (bare metal
# ships TS source so it never hit this) -- this is what broke the email channel on
# Docker deployments, so the rewrite must happen before this copy.
COPY --from=email-build --chown=node:node /email /app/email
# Symlink openclaw into the email plugin so its externalised
# "openclaw/plugin-sdk/*" imports resolve natively (require(esm)), letting the
# loader skip jiti's babel transform of the 407KB ESM bundle on every fresh
# pod. Mirrors the team-orchestration/easy-models symlinks and the bare-metal
# email install, which already carries this link. If resolution ever fails,
# jiti falls back to the transform, so the worst case is the status quo.
RUN ln -sfn /app/team-orchestration/node_modules/openclaw /app/email/node_modules/openclaw

# Stamp build info (version + commit from build args; no .git in context)
ARG BUILD_COMMIT
ARG BUILD_VERSION
RUN printf '{"version":"%s","commit":"%s","builtAt":"%s"}' \
      "${BUILD_VERSION}" "${BUILD_COMMIT}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      > /app/team-orchestration/build-info.json \
    && chown node:node /app/team-orchestration/build-info.json

# Native credential broker. Verify the published checksum while assembling the
# runtime, then retain only the static executable and its small checksum record.
COPY --from=easy-vault-bin /easy-vault /usr/local/bin/easy-vault
COPY --from=easy-vault-bin /easy-vault.sha256 /usr/local/share/easy-vault/easy-vault.sha256
RUN chmod 0755 /usr/local/bin/easy-vault \
    && chown root:root /usr/local/bin/easy-vault \
    && ln -s easy-vault /usr/local/bin/easy \
    && cd /usr/local/bin \
    && sha256sum --check /usr/local/share/easy-vault/easy-vault.sha256

# Copy deploy files (start script + seed config)
COPY --chown=node:node ops/deploy /app/deploy
RUN chmod +x /app/deploy/start.sh

ENV OPENCLAW_STATE_DIR=/data/state
# V8 compile cache on the persistent state volume (PVC on k8s, host volume on
# compose), so pod restarts and reschedules boot with warm bytecode instead of
# recompiling the whole module graph. entry.ts already enables the cache; this
# only places it somewhere that survives the container. Unset, Node defaults to
# the container-local tmpdir, which made every fresh pod a cold compile. The
# first boot after an image roll is still cold (entries are content-keyed) and
# each generation costs ~34MB. Bare metal sets the same var via systemd drop-in.
ENV NODE_COMPILE_CACHE=/data/state/.node-compile-cache
ENV HOME=/home/node
ENV NODE_ENV=production
# Cap glibc malloc arenas. On glibc (this base is node:24-bookworm) the default
# arena count is ~8 x CPU cores; Node's libuv/V8/GC threads each acquire their
# own arena, and every arena retains its own high-water mark that glibc does not
# return to the OS. Boot allocates transiently across many arenas, so peak RSS
# tracks the SUM of per-arena high-waters rather than live heap. The v2 model-
# catalogue / providers-store lane added more boot-time native + transient work
# (providers-store seeding, the curated-models scrub, the config overlay, a 4th
# SQLite connection), which stepped peak-RSS-at-ready +~100MB (920MB -> ~1016MB,
# 0.3.10 -> 0.3.11) with NO matching retained heap (adversarially verified: every
# providers-store data structure sums to <~12MB). Collapsing to 2 arenas removes
# that per-arena spread; it is reversible and has negligible impact on this
# I/O-bound gateway. Pair with the boot heapUsed-vs-RSS trace to confirm.
ENV MALLOC_ARENA_MAX=2
# Stop glibc holding freed memory hostage in the brk main arena. By default
# MMAP_THRESHOLD starts at 128KB but grows dynamically (to 32MB) when large
# buffers are freed, which retains exactly those buffers in the one region
# glibc can only return by trimming from the top; TRIM_THRESHOLD likewise
# grows and delays that trim. On a memory-capped tenant this produced a
# permanent RSS ratchet: a confirmed 941MB resident [heap] arena beside a
# 223MB live JS heap, OOM-killing a 4GiB instance daily (#269). Pinning both
# at 128KB keeps large allocations in mmap (truly returned on free) and trims
# the arena promptly. Trialled 24h on a production tenant and a dev host:
# idle ratchet eliminated (+8MiB/h -> ~0 overnight), no CPU/boot/latency
# regression. Cost: repeated >=128KB native alloc/free cycles pay mmap+fault
# instead of arena reuse -- negligible for this I/O-bound gateway, same
# rationale as the arena cap above. Container-wide like MALLOC_ARENA_MAX, so
# child processes inherit it. Watch cpu_pct/throttle on early tenants after
# rollout; revert = delete these two lines.
ENV MALLOC_TRIM_THRESHOLD_=131072
ENV MALLOC_MMAP_THRESHOLD_=131072
# OPENCLAW_PUBLIC_URL is intentionally NOT set image-side. It must be
# supplied at runtime (compose env, systemd drop-in, or `docker run -e`)
# pointing at this gateway's public base URL (no trailing slash). Required
# for webhooks and any future feature that mints publicly-reachable URLs.
# If unset, the gateway boots fine but logs a warning and reports those
# features as unavailable via `flow.runtime.capabilities`.
# Telemetry opt-outs. Third-party CLIs that users install on demand (claude /
# codex / gemini and anything else) default to vendor phone-home; turn that off
# by default. Easy is the user's computer, so these are defaults, not locks -- a
# user can re-enable per process or in their own tool settings. DISABLE_TELEMETRY
# + DISABLE_ERROR_REPORTING cover Claude Code (Statsig + Sentry); DO_NOT_TRACK is
# the cross-tool convention (Bun and many CLIs). These vars must stay in the
# spawn-env allowlist (easyclaw/src/infra/agent-runtime-env.ts) or the agent
# runtime scrub strips them from harness processes.
ENV DO_NOT_TRACK=1
ENV DISABLE_TELEMETRY=1
ENV DISABLE_ERROR_REPORTING=1
# Gemini CLI has no telemetry env var at all; its Clearcut usage stats are
# controlled only via settings files. Seed the system DEFAULTS file (lowest
# precedence) so telemetry is off unless the user opts back in via their own
# settings.json. Codex CLI is likewise config-only; its opt-out is written by the
# codex-setup skill into ~/.codex/config.toml at install time.
RUN mkdir -p /etc/gemini-cli \
    && printf '{"privacy":{"usageStatisticsEnabled":false}}\n' > /etc/gemini-cli/system-defaults.json

# Persistent, user-controlled tool installs. Easy is the user's computer, so tools
# they (or their agent) install MUST survive restarts and image rolls. ONLY
# /data/state and /home/node/.openclaw are on the per-tenant PVC; the old /data/tools
# was the container OVERLAY and was WIPED on every roll (the source of the "I
# installed it but it vanished" bug, and of the base-prompt note that wrongly
# promised toolbox persistence). /data/state/tools is on the PVC, so installs here
# persist. The dirs are created at boot by start.sh -- the PVC mounts over
# /data/state at runtime, so a build-time mkdir under it would be hidden.
# Set AFTER the build-time global installs (claude-code, playwright, above) so those
# still bake into /usr/local and are never redirected onto the runtime mount.
ENV EASY_TOOLS=/data/state/tools
ENV TOOLBOX_DIR=${EASY_TOOLS}
ENV NPM_CONFIG_PREFIX=${EASY_TOOLS}/npm
# One npm/pip cache for the whole instance, shared through the easy-tools group
# like the install prefixes above. Without this, every runtime principal builds
# its own ~/.npm (~500 MB each) inside a root-711 home the safeguard cannot even
# size, which is what filled a 20 GB tenant PVC in #396.
ENV NPM_CONFIG_CACHE=${EASY_TOOLS}/npm-cache
ENV PIP_TARGET=${EASY_TOOLS}/pip
ENV PYTHONPATH=${EASY_TOOLS}/pip
ENV PIP_CACHE_DIR=${EASY_TOOLS}/pip-cache
ENV PIPX_HOME=${EASY_TOOLS}/pipx
ENV PIPX_BIN_DIR=${EASY_TOOLS}/bin
ENV CARGO_HOME=${EASY_TOOLS}/cargo
ENV RUSTUP_HOME=${EASY_TOOLS}/rustup
ENV GOPATH=${EASY_TOOLS}/go
ENV GOBIN=${EASY_TOOLS}/bin
# uv: tool environments, downloaded Pythons and cache all land on the PVC.
# UV_TOOL_BIN_DIR reuses $EASY_TOOLS/bin (already on PATH below), so `uv tool
# install <x>` puts a runnable, persistent binary straight onto PATH.
ENV UV_TOOL_DIR=${EASY_TOOLS}/uv/tools
ENV UV_TOOL_BIN_DIR=${EASY_TOOLS}/bin
ENV UV_PYTHON_INSTALL_DIR=${EASY_TOOLS}/uv/python
ENV UV_CACHE_DIR=${EASY_TOOLS}/uv/cache
# pnpm: PNPM_HOME holds the global bin AND the global package/store tree, so
# `pnpm add -g <x>` survives restarts. pnpm v11 puts binaries in $PNPM_HOME/bin,
# v10 (current) directly in $PNPM_HOME — both are on PATH below to be safe.
ENV PNPM_HOME=${EASY_TOOLS}/pnpm
# Yarn (Berry): no `yarn global add`, so there are no global binaries to persist,
# but keep its global data + cache on the PVC. Classic yarn honours
# YARN_CACHE_FOLDER too.
ENV YARN_GLOBAL_FOLDER=${EASY_TOOLS}/yarn
ENV YARN_CACHE_FOLDER=${EASY_TOOLS}/yarn/cache
ENV PATH="${EASY_TOOLS}/bin:${EASY_TOOLS}/npm/bin:${EASY_TOOLS}/pip/bin:${EASY_TOOLS}/cargo/bin:${PNPM_HOME}/bin:${PNPM_HOME}:${PATH}"
ENV FLOWDOWN_CLI_PATH=/app/team-orchestration/flowdown/runtime/cli/flowdown.mjs
# Google Workspace CLI (gws) is NOT baked -- the user installs it on demand (e.g.
# `npm i -g @googleworkspace/cli`, or the static musl binary into $EASY_TOOLS/bin)
# and it persists because the install prefix above is now on the PVC. These gws
# config variables remain only for legacy direct-login tenants. New brokered
# connections override the config directory with a per-connection cache beneath
# the gateway-derived agent cache and never store OAuth material there.
ENV GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/data/state/gws
ENV GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND=file
# Mirror the install-redirect env into login shells too, so SSH-based sandbox
# agents (fresh env, no inherited container ENV) install into the same persistent
# tools area as the main agent.
RUN printf '%s\n' \
      'export EASY_TOOLS=/data/state/tools' \
      'export TOOLBOX_DIR="$EASY_TOOLS"' \
      'export NPM_CONFIG_PREFIX="$EASY_TOOLS/npm" NPM_CONFIG_CACHE="$EASY_TOOLS/npm-cache"' \
      'export PIP_TARGET="$EASY_TOOLS/pip" PYTHONPATH="$EASY_TOOLS/pip" PIP_CACHE_DIR="$EASY_TOOLS/pip-cache"' \
      'export PIPX_HOME="$EASY_TOOLS/pipx" PIPX_BIN_DIR="$EASY_TOOLS/bin"' \
      'export CARGO_HOME="$EASY_TOOLS/cargo" RUSTUP_HOME="$EASY_TOOLS/rustup" GOPATH="$EASY_TOOLS/go" GOBIN="$EASY_TOOLS/bin"' \
      'export UV_TOOL_DIR="$EASY_TOOLS/uv/tools" UV_TOOL_BIN_DIR="$EASY_TOOLS/bin"' \
      'export UV_PYTHON_INSTALL_DIR="$EASY_TOOLS/uv/python" UV_CACHE_DIR="$EASY_TOOLS/uv/cache"' \
      'export PNPM_HOME="$EASY_TOOLS/pnpm"' \
      'export YARN_GLOBAL_FOLDER="$EASY_TOOLS/yarn" YARN_CACHE_FOLDER="$EASY_TOOLS/yarn/cache"' \
      'export GOOGLE_WORKSPACE_CLI_CONFIG_DIR=/data/state/gws GOOGLE_WORKSPACE_CLI_KEYRING_BACKEND=file' \
      'export DO_NOT_TRACK=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1' \
      'export PATH="$EASY_TOOLS/bin:$EASY_TOOLS/npm/bin:$EASY_TOOLS/pip/bin:$EASY_TOOLS/cargo/bin:$PNPM_HOME/bin:$PNPM_HOME:$PATH"' \
      > /etc/profile.d/easy-tools.sh

# Jiti runtime cache dir (writable by the gateway user). With extensions,
# team-orchestration and easy-models all shipping compiled, only tenant-added
# TS extensions compile at runtime; no build-time warm-up needed. The
# warm-up logs and /tmp/gateway-ready.json report any runtime compiles.
RUN mkdir -p /app/node_modules/.cache/jiti \
    && chown -R node:node /app/node_modules/.cache

WORKDIR /app

# Health check: the Node gateway reports ready only after warm-up completes.
HEALTHCHECK --interval=30s --timeout=10s --start-period=120s --retries=3 \
    CMD curl -f http://127.0.0.1:18789/health || exit 1

# Ports: Gateway (18789), Bridge (18790)
EXPOSE 18789 18790

# Override base image entrypoint and start the gateway.
ENTRYPOINT []
CMD ["sh", "/app/deploy/start.sh"]
