# ORI V STUDIO — Stateless Next.js Production Application Image
#
# Security & Architecture Invariants:
# - Runs Next.js standalone build as unprivileged `orivapp` user
# - Contains ZERO Docker CLI/socket and ZERO embedded compiler toolchains
# - Stateless across horizontal replicas when ORIV_QUEUE_BACKEND=redis & ORIV_ARTIFACT_STORAGE_MODE=cloud

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_OPTIONS="--max-old-space-size=6144"
RUN npm run build

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS runner
WORKDIR /app

LABEL org.opencontainers.image.title="oriv-studio-app" \
      org.opencontainers.image.description="ORI V STUDIO stateless Next.js application server" \
      org.opencontainers.image.vendor="ORI V STUDIO"

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0

RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    && useradd --create-home --shell /usr/sbin/nologin orivapp

COPY --from=builder --chown=orivapp:orivapp /app/.next/standalone ./
COPY --from=builder --chown=orivapp:orivapp /app/.next/static ./.next/static
COPY --from=builder --chown=orivapp:orivapp /app/public ./public

USER orivapp
EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=4s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "server.js"]
