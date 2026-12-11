# syntax=docker/dockerfile:1

ARG TARGET=api-runtime

FROM node:22-slim AS dependencies
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY services/api/package.json services/api/package.json
RUN --mount=type=cache,target=/root/.npm npm ci

FROM dependencies AS api-build
COPY . .
RUN npm run build:api

FROM node:22-slim AS api-prod-deps
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY services/api/package.json services/api/package.json
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev \
      --workspace @adamratzman/contracts \
      --workspace @adamratzman/api \
      --include-workspace-root=false

FROM node:22-slim AS api-runtime
WORKDIR /app

COPY --from=api-prod-deps /app /app
COPY --from=api-build /app/packages/contracts/dist packages/contracts/dist
COPY --from=api-build /app/services/api/dist services/api/dist

ENV NODE_ENV=production
WORKDIR /app/services/api

FROM ${TARGET} AS final
