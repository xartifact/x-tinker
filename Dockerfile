FROM node:24-bookworm-slim AS builder
WORKDIR /workspace
RUN corepack enable

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/shared/package.json ./packages/shared/
COPY packages/cli/package.json ./packages/cli/
COPY packages/sdk/package.json ./packages/sdk/
COPY packages/db/package.json ./packages/db/
COPY apps/server/package.json ./apps/server/
COPY apps/ui/package.json ./apps/ui/
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY packages ./packages
COPY apps ./apps
RUN pnpm build:ui
RUN pnpm --filter @xartifact/x-tinker-server deploy --prod --legacy /out/server

FROM oven/bun:1 AS runner
WORKDIR /app
COPY --from=builder /out/server ./
COPY --from=builder /workspace/apps/ui/dist ./apps/ui/dist

ENV PORT=3200
ENV NODE_ENV=production
ENV UI_DIST_PATH=/app/apps/ui/dist
EXPOSE 3200
CMD ["bun", "src/index.ts"]
