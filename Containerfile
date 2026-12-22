# Stage 1: client build (and full workspace dependencies; build tools for better-sqlite3).
FROM node:24-trixie-slim AS build
WORKDIR /app
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY client/package.json ./client/
RUN npm ci
COPY . .
RUN npm run build

# Stage 2: production dependencies only (server workspace; native modules built for Debian 13).
FROM node:24-trixie-slim AS prod-deps
WORKDIR /app
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 make g++ \
 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY server/package.json ./server/
COPY client/package.json ./client/
RUN npm ci --omit=dev --workspace server

# Stage 3: distroless runtime, nonroot (uid/gid 65532).
FROM gcr.io/distroless/nodejs24-debian13:nonroot AS runtime
WORKDIR /app
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    ANZO_DATA_DIR=/data \
    ANZO_AUDIO_DIR=/audio \
    ANZO_CONTENT_DIR=/app/content \
    HOME=/tmp
COPY --chown=65532:65532 --from=build /app/client/dist ./client/dist
# The server reads the instruction/confirmation-word catalogs from client/src/i18n at startup.
COPY --chown=65532:65532 --from=build /app/client/src/i18n ./client/src/i18n
COPY --chown=65532:65532 --from=prod-deps /app/node_modules ./node_modules
# scripts/content/sources.js is imported by server/src/ops/corrections.js at runtime; it needs yaml (root package).
COPY --chown=65532:65532 --from=build /app/node_modules/yaml ./node_modules/yaml
COPY --chown=65532:65532 server ./server
COPY --chown=65532:65532 content ./content
COPY --chown=65532:65532 scripts/seed-users.js ./scripts/seed-users.js
COPY --chown=65532:65532 scripts/content ./scripts/content
COPY --chown=65532:65532 config/seed.example.json ./config/seed.example.json
COPY --chown=65532:65532 package.json ./
COPY --chown=65532:65532 docker/entrypoint.js ./docker/entrypoint.js
COPY --chown=65532:65532 docker/entrypoint-lib.js ./docker/entrypoint-lib.js
USER 65532:65532
EXPOSE 3000
CMD ["/app/docker/entrypoint.js"]
