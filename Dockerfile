# syntax=docker/dockerfile:1
#
# One image: API, SSE and the built client on port 3000, state under /data.
# Build with `docker build -t simbot:X.Y.Z .` (see README). The build needs network once, to
# build the Seed SimC Build from SimC's git and bake its item data; running the image does not.

# The Seed SimC Build's commit on SimC's active branch. Bump it to ship a newer seed.
ARG SIMC_REF=970cd0d5542838e7a4bf8984bb5bf1472215362a

# What builds SimC: the image itself does, for every SimC Update (apps/server/src/simc/source.ts).
FROM oven/bun:1-slim AS toolchain
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates clang git libclang-rt-dev lld llvm make \
 && rm -rf /var/lib/apt/lists/*

FROM oven/bun:1-slim AS build
WORKDIR /app
COPY package.json bun.lock ./
COPY apps/client/package.json apps/client/
COPY apps/server/package.json apps/server/
COPY packages/shared/package.json packages/shared/
COPY packages/simc/package.json packages/simc/
RUN bun install --frozen-lockfile
COPY tsconfig.base.json tsconfig.json biome.json ./
COPY apps apps
COPY packages packages
RUN bun run build

# Builds the Seed SimC Build from SimC's git with generic CPU flags, runs it once for build.json,
# and builds its item-meta and item-icons.
FROM toolchain AS bake
WORKDIR /app
COPY --from=build /app /app
ARG SIMC_REF
RUN bun apps/server/src/simc/bake-seed-cli.ts /seed "${SIMC_REF}"

FROM toolchain
WORKDIR /app
COPY package.json bun.lock ./
COPY apps/client/package.json apps/client/
COPY apps/server/package.json apps/server/
COPY packages/shared/package.json packages/shared/
COPY packages/simc/package.json packages/simc/
RUN bun install --frozen-lockfile --production
COPY apps/server apps/server
COPY packages packages
COPY --from=build /app/apps/client/dist apps/client/dist
COPY --from=bake /seed /app/seed

# Any uid/gid can run it (`user:` in compose): /data is world-writable, so a fresh named volume
# takes the running user's ownership for everything the app creates.
RUN mkdir /data && chmod 0777 /data
ENV NODE_ENV=production \
    HOME=/tmp \
    PORT=3000 \
    SIMBOT_DATA_DIR=/data \
    SIMBOT_SEED_DIR=/app/seed
USER 1000:1000
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:3000/api/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["bun", "apps/server/src/main.ts"]
