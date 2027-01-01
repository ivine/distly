# syntax=docker/dockerfile:1
FROM oven/bun:1 AS builder
WORKDIR /app

COPY package.json bun.lock tsconfig.json ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/parser/package.json packages/parser/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN bun install --frozen-lockfile

COPY packages ./packages
COPY apps/server ./apps/server
COPY apps/web ./apps/web
RUN bun run --cwd apps/web build && bun run --cwd apps/server build

FROM oven/bun:1-slim AS runtime
ENV NODE_ENV=production \
    DISTLY_PORT=3180 \
    DISTLY_DATA_DIR=/data \
    DISTLY_WEB_DIST=/app/apps/web/dist \
    TZ=Asia/Shanghai
WORKDIR /app
COPY --from=builder /app/apps/server/dist /app/apps/server/dist
COPY --from=builder /app/apps/web/dist /app/apps/web/dist

VOLUME ["/data"]
EXPOSE 3180
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "const p=Number(process.env.DISTLY_PORT||3180);const r=await fetch('http://127.0.0.1:'+p+'/api/health');process.exit(r.ok?0:1)"]
CMD ["bun", "/app/apps/server/dist/index.js"]
