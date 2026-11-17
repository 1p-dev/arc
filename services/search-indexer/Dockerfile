# Build stage. better-sqlite3 is a native module: `npm ci` fetches its prebuilt
# binary from GitHub and, when that fails, compiles it with node-gyp. The slim
# image has no compiler or Python, so one timed-out download failed the whole
# build (roll 123 on mai, 2026-11-17: "prebuild-install warn install Request
# timed out", then node-gyp found no Python). When the first install fails, the
# compilers are installed in this stage only and the install runs again,
# compiling from the package's own sources against this image's Node headers
# (`npm_config_nodedir`, so node-gyp does not fetch them from nodejs.org). A
# build whose download works does exactly what it did before, with no extra
# fetch, and the final image never holds a compiler.
FROM node:22-bookworm-slim AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci || { \
    echo "npm ci failed: installing the compilers and building native modules from source"; \
    apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && npm_config_build_from_source=true npm_config_nodedir=/usr/local npm ci; \
  }

COPY tsconfig.json ./
COPY src ./src
# The wire contract shared with the runtime reader. Tiny, and needed by the
# build-time contract gate below.
COPY contracts ./contracts

ARG BUILD_VERSION=0.0.0
# Version stamp. CI release builds -- the images rolled to k8s -- pass the git
# release tag (e.g. 0.3.23). Every other build leaves the bare 0.0.0 sentinel;
# server.ts renders that as a date-stamp dev build (M.D.HHMM). We do NOT bake a
# fabricated dev stamp into the file here, so the dev-version logic lives in one
# place (server.ts). builtAt always records the real build time.
# See search-indexer/src/server.ts.
RUN printf '{"version":"%s","builtAt":"%s"}' "${BUILD_VERSION}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > /app/build-info.json

# Build-time contract gate. Deliberately ONE test file: it replays the recorded
# runtime payloads through the real reader client, needs no network, database or
# runtime, and runs in about a second. It exists because a runtime wire change
# once broke this service silently for twelve days (see contracts/
# gateway-session-reader/README.md). Keep this gate small -- it is a smoke check
# on the wire contract, not a place to add the suite.
RUN npm run test:contract

RUN npm run build

# Runtime stage: the same base, so its layers are shared and nothing more is
# pulled, and /app exactly as the single-stage image had it.
FROM node:22-bookworm-slim

WORKDIR /app

COPY --from=build /app /app

ENV SEARCH_INDEXER_PORT=4318

EXPOSE 4318

CMD ["npm", "start"]
