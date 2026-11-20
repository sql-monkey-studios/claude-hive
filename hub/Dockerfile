# The hive hub. Build: needs hub.config.json next to this file (copy hub.config.example.json).
FROM node:20-bookworm-slim AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:20-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8787 HUB_DB=/data/hub.db HUB_CONFIG=/app/hub.config.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json /app/hub.config.json ./
EXPOSE 8787
CMD ["node", "dist/server/index.js"]
