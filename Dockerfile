# syntax=docker/dockerfile:1.7
# Minimal self-hosted container for The Librarian 2.0
# Uses Node 24 LTS native `node:sqlite` (zero native C++ addons, zero external databases).

FROM node:24-alpine AS builder

WORKDIR /src

RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

# Copy workspace manifests first for deterministic layer caching.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/core/package.json ./packages/core/package.json
COPY packages/web/package.json ./packages/web/package.json
COPY packages/server-node/package.json ./packages/server-node/package.json
COPY packages/cli/package.json ./packages/cli/package.json
COPY apps/docs/package.json ./apps/docs/package.json

RUN pnpm install --frozen-lockfile \
    --filter @the-librarian/core \
    --filter @the-librarian/web \
    --filter @the-librarian/server-node

# Copy source and build core, web SPA, and Node 24 server.
COPY packages/core ./packages/core
COPY packages/web ./packages/web
COPY packages/server-node ./packages/server-node

RUN pnpm --filter @the-librarian/core build \
 && pnpm --filter @the-librarian/web build \
 && pnpm --filter @the-librarian/server-node build \
 && pnpm --filter @the-librarian/server-node deploy --prod /app/deploy \
 && cp -r /src/packages/web/dist-app /app/web

FROM node:24-alpine AS runner

LABEL org.opencontainers.image.title="The Librarian" \
      org.opencontainers.image.description="Lossless transcript memory, read-only SQL search, and token analytics for AI agents" \
      org.opencontainers.image.source="https://github.com/code-ministry-ltd/the-librarian" \
      org.opencontainers.image.licenses="Apache-2.0"

WORKDIR /app

# Keep application code and static SPA owned by root (read-only to `node`); only `/data` is writable.
RUN mkdir -p /data && chown -R node:node /data

COPY --from=builder /app/deploy /app
COPY --from=builder /app/web /app/web

ENV NODE_ENV=production \
    LIBRARIAN_HOST=0.0.0.0 \
    LIBRARIAN_PORT=8787 \
    LIBRARIAN_DATA_DIR=/data \
    LIBRARIAN_STATIC_DIR=/app/web

EXPOSE 8787
VOLUME ["/data"]

USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.LIBRARIAN_PORT || 8787) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "dist/bin.js"]
