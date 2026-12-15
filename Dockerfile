FROM node:22-bookworm-slim AS build
WORKDIR /app

COPY frontend/package.json frontend/package-lock.json ./frontend/
RUN npm ci --prefix frontend --no-audit --no-fund
COPY frontend/build.mjs ./frontend/
COPY frontend/src/ ./frontend/src/
COPY src/shared/ ./src/shared/
RUN node frontend/build.mjs

FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV INFINITE_CODE_HOME=/data \
    INFINITE_CODE_HOST=0.0.0.0 \
    INFINITE_CODE_SKIP_WEB_BUILD=1 \
    TZ=Asia/Shanghai

RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git ca-certificates tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o node -g node /data /data/data /data/logs /data/workspace

COPY main.mjs package.json ./
COPY src/ ./src/
COPY harnesses/ ./harnesses/
COPY scripts/ensure-web-dist.mjs ./scripts/
COPY web/ ./web/
COPY --from=build /app/web/dist/ ./web/dist/
# A checkout or archive extracted with umask 077 must still be readable by node.
RUN chmod -R a=rX /app

USER node
VOLUME ["/data"]
EXPOSE 47100
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
    CMD ["node", "-e", "require('node:http').get('http://127.0.0.1:47100/', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"]
ENTRYPOINT ["node", "main.mjs"]
