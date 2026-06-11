FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src

ARG BUILD_VERSION=0.0.0
# CI passes the release tag; bare-metal/server builds fall back to a
# build-time dev stamp so the version is never a bare 0.0.0.
RUN if [ "${BUILD_VERSION}" = "0.0.0" ]; then BV="0.0.0-dev.$(date -u +%Y%m%d%H%M)"; else BV="${BUILD_VERSION}"; fi     && printf '{"version":"%s","builtAt":"%s"}' "$BV" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > /app/build-info.json

RUN npm run build

ENV SEARCH_INDEXER_PORT=4318

EXPOSE 4318

CMD ["npm", "start"]
