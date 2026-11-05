# syntax=docker/dockerfile:1
# Sales OS: two runtime targets from one Dockerfile.
#   docker build --target service -t sales-os:local .          # Fastify API, webhooks, jobs (port 8080)
#   docker build --target console -t sales-os-console:local .  # Next.js console, standalone (port 3000)

# ---- deps: full workspace install ----
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY service/package.json service/package.json
COPY console/package.json console/package.json
RUN npm ci

# ---- service-build: compile the service (tsc) ----
FROM deps AS service-build
COPY service service
RUN npm run build -w service

# ---- console-build: Next.js standalone build ----
FROM deps AS console-build
ENV NEXT_TELEMETRY_DISABLED=1 NODE_ENV=production
COPY console console
RUN npm run build -w console

# ---- prod-deps: runtime dependencies for the service only ----
FROM node:22-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY service/package.json service/package.json
COPY console/package.json console/package.json
RUN npm ci --omit=dev -w service --include-workspace-root=false

# ---- console runtime ----
FROM node:22-alpine AS console
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app
# Standalone output keeps the monorepo layout: server.js lives under console/.
COPY --from=console-build --chown=node:node /app/console/.next/standalone ./
COPY --from=console-build --chown=node:node /app/console/.next/static console/.next/static
COPY --from=console-build --chown=node:node /app/console/public console/public
USER node
WORKDIR /app/console
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/login" >/dev/null || exit 1
CMD ["node", "server.js"]

# ---- service runtime (last stage = default target) ----
FROM node:22-alpine AS service
ENV NODE_ENV=production \
    PORT=8080 \
    CONFIG_DIR=/app/config
WORKDIR /app
COPY --from=prod-deps --chown=node:node /app/node_modules node_modules
COPY --from=service-build --chown=node:node /app/service/package.json service/package.json
COPY --from=service-build --chown=node:node /app/service/dist service/dist
COPY --chown=node:node config config
USER node
WORKDIR /app/service
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" >/dev/null || exit 1
# Migrations: `node dist/store/postgres/migrate.js` (run by the compose "migrate" service / Coolify pre-deploy).
CMD ["node", "dist/main.js"]
