# School Portal API image (also used for the worker, migrations, backups and restore tests).
# Build from the repository root:  docker build -f deploy/api.Dockerfile -t school-portal-api .
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY api/package.json api/package.json
COPY web/package.json web/package.json
RUN npm ci --workspace api --include-workspace-root --ignore-scripts
COPY api api
RUN npm run build -w api

FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY api/package.json api/package.json
COPY web/package.json web/package.json
RUN npm ci --workspace api --omit=dev --ignore-scripts

FROM node:22-alpine
ENV NODE_ENV=production TZ=Asia/Karachi
RUN apk add --no-cache tzdata tini && addgroup -S portal && adduser -S portal -G portal
WORKDIR /app
COPY --from=deps /app/node_modules node_modules
COPY --from=build /app/api/dist api/dist
COPY api/package.json api/package.json
COPY api/db api/db
COPY api/scripts api/scripts
RUN mkdir -p api/storage api/backups && chown -R portal:portal api/storage api/backups
USER portal
WORKDIR /app/api
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:3000/api/v1/health >/dev/null || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "dist/main.js"]
