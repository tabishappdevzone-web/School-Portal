# School Portal web portal: static build served by nginx, /api proxied to the API.
# Build from the repository root:  docker build -f deploy/web.Dockerfile -t school-portal-web .
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY api/package.json api/package.json
COPY web/package.json web/package.json
RUN npm ci --workspace web --include-workspace-root
COPY web web
RUN npm run build -w web

FROM nginx:1.27-alpine
COPY deploy/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/web/dist /usr/share/nginx/html
EXPOSE 8080
