# syntax=docker/dockerfile:1

FROM node:20-alpine AS base
WORKDIR /app

# Install dependencies
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
# The MCP Apps view (dist/ui/app.html) is built from ui/ by scripts/build-ui.mjs.
COPY ui ./ui
COPY scripts/build-ui.mjs ./scripts/build-ui.mjs
RUN npm run build

FROM node:20-alpine AS runner
WORKDIR /app

# Copy production dependencies and build output
COPY --from=base /app/node_modules ./node_modules
COPY package.json ./package.json
COPY --from=build /app/dist ./dist
# Static /.well-known files (Google Connected Apps domain token).
COPY well-known ./well-known
# The icon served at /favicon.ico and /icon.png (src/favicon.ts).
COPY assets/icon.png assets/favicon.ico ./assets/

ENV NODE_ENV=production \
    GENERECT_API_BASE=https://api.generect.com \
    GENERECT_TIMEOUT_MS=300000

EXPOSE 3000

CMD ["node", "dist/server.js"]


