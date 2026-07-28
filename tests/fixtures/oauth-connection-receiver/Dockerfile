FROM node:22-alpine

WORKDIR /app
COPY --chown=node:node server.mjs ./server.mjs

USER node
EXPOSE 19792

CMD ["node", "server.mjs"]
