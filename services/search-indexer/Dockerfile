FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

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

ENV SEARCH_INDEXER_PORT=4318

EXPOSE 4318

CMD ["npm", "start"]
