FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src

RUN npm run build

ENV SEARCH_INDEXER_PORT=4318

EXPOSE 4318

CMD ["npm", "start"]
