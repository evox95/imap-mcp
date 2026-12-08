# syntax=docker/dockerfile:1
# Pinned by digest for reproducible builds; Dependabot keeps it current.
ARG NODE_IMAGE=node:26-alpine3.25@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb

# The build stage runs on the build host's platform: production dependencies are
# pure JavaScript, so its output is valid for every target platform.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM ${NODE_IMAGE}
ARG VERSION=0.0.0-dev
LABEL org.opencontainers.image.title="imap-mcp" \
      org.opencontainers.image.description="Self-hosted MCP server for read-first IMAP mailbox access with optional drafts. Never sends email." \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.source="https://github.com/evox95/imap-mcp" \
      org.opencontainers.image.vendor="BESTCODING" \
      org.opencontainers.image.version="${VERSION}" \
      io.modelcontextprotocol.server.name="io.github.evox95/imap-mcp"
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3005
WORKDIR /app
# npm and corepack are not needed at runtime; removing them shrinks the attack surface.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn* /usr/local/bin/yarn*
COPY --from=build --chown=root:root /app/package.json ./package.json
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/dist ./dist
USER node
EXPOSE 3005
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3005)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Node handles SIGTERM itself (graceful shutdown); run with `init: true` or --init for zombie reaping.
ENTRYPOINT ["node", "dist/index.js"]
