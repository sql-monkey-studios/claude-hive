# The hive hub. Built from the repo root (#344), because the hub uses the core's shared files (core/src/shared):
#   docker build -f hub/Dockerfile .   (needs hub/hub.config.json; copy hub/hub.config.example.json)
FROM node:20-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
# /core/src/shared beside /app, as core/ sits beside hub/ in the repo: hub/scripts/sync-core.mjs reads ../core
COPY core/src/shared /core/src/shared
WORKDIR /app
COPY hub/package.json hub/package-lock.json ./
COPY hub/scripts ./scripts
RUN npm ci
COPY hub/ .
RUN npm run build && npm prune --omit=dev

FROM node:20-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8787 HUB_DB=/data/hub.db HUB_CONFIG=/app/hub.config.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json /app/hub.config.json ./
EXPOSE 8787
CMD ["node", "dist/server/index.js"]
