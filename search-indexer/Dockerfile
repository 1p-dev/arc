FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src

ARG BUILD_VERSION=0.0.0
# Version stamp. CI release builds -- the images rolled to k8s -- pass the git
# release tag (e.g. 0.3.23). Every other build leaves the bare 0.0.0 sentinel;
# server.ts renders that as a date-stamp dev build (M.D.HHMM). We do NOT bake a
# fabricated dev stamp into the file here, so the dev-version logic lives in one
# place (server.ts). builtAt always records the real build time.
# See search-indexer/src/server.ts.
RUN printf '{"version":"%s","builtAt":"%s"}' "${BUILD_VERSION}" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > /app/build-info.json

RUN npm run build

ENV SEARCH_INDEXER_PORT=4318

EXPOSE 4318

CMD ["npm", "start"]
