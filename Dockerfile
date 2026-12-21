# syntax=docker/dockerfile:1.29.0@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183

# The -alpine3.25 suffix is load-bearing, not cosmetic: the runtime stage copies
# this image's node binary onto its own Alpine base, so the two must share a
# release line (libstdc++/musl ABI). The suffixed tag is the same digest as bare
# `26.14.0-alpine`, but Renovate's docker versioning keeps the suffix, so a node
# bump can no longer move the line underneath the runtime. The line itself now
# moves through the :alpine preset's `alpine line` PR, together with the
# runtime base. The runtime stage's line tripwire enforces the match.
FROM node:26.15.1-alpine3.25@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS base
# Installed with npm, not corepack: Node 25 stopped bundling corepack, so on
# the 26 image `corepack enable` is command-not-found (exit 127). This is the
# repo's one deliberate npm call, and the pnpm-only rule does not cover it:
# that rule is about resolving *this project's* dependencies, while this runs
# before any project file is copied in, to install pnpm itself.
# renovate: datasource=npm depName=pnpm
# Must match package.json "packageManager" exactly. On a mismatch pnpm does not
# fail — it silently switches to the packageManager version, downloading it
# mid-build, so this ARG would name a pnpm that never actually runs.
ARG PNPM_VERSION=12.30.1
RUN npm install --global pnpm@$PNPM_VERSION
WORKDIR /app
# Set here, not just in the runtime stage: `next build` runs in the build stage
# (which inherits from base), and the runtime stage is a fresh FROM that never
# sees it. With this only on runtime, telemetry stayed ENABLED for every image
# build — "Attention: Next.js now collects completely anonymous telemetry" is
# visible in build-image CI logs. The runtime copy is still needed separately:
# runtime does not inherit from base.
ENV NEXT_TELEMETRY_DISABLED=1

# --- deps stage: install all deps (including dev) for build ---
FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

# --- build stage: compile Next.js, generate Prisma client, prune devDeps ---
FROM base AS build
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build pnpm db:generate

# Declare GIT_SHA AFTER deps + db:generate so layer cache for those stays warm.
# The default 'unknown' applies to local `docker build` without --build-arg;
# CI passes the real value. NEXT_PUBLIC_* gets inlined into the JS bundle.
ARG GIT_SHA=unknown
ENV NEXT_PUBLIC_GIT_SHA=$GIT_SHA

# Sentry: no DSN is baked in. SENTRY_DSN (server + worker) and
# SENTRY_BROWSER_DSN (rendered into the page by the root layout) are read at
# RUNTIME from the container env, so this one image serves every deployment.
#
# Source-map upload (optional) is the only build-time Sentry work. The three
# ARGs below are non-secret identifiers; empty means "not configured" and the
# upload is skipped. SENTRY_AUTH_TOKEN is a write token, so it is NOT an ARG
# (buildkit's SecretsUsedInArgOrEnv lint flags that: the value would land in
# image history). It is mounted inline on the build RUN below, available as an
# env var ONLY during that step and never persisted in any layer:
#   docker build --secret id=sentry_auth_token,src=/path/to/token ...
# When the secret is absent, buildkit doesn't set the env var, withSentryConfig's
# authToken is undefined, and the upload no-ops.
# (An ARG is visible to this stage's RUN steps as an env var; no ENV needed,
# and nothing Sentry-related reaches the runtime stage.)
ARG SENTRY_ORG
ARG SENTRY_PROJECT
ARG SENTRY_URL
ENV LOG_LEVEL=info
RUN --mount=type=secret,id=sentry_auth_token,env=SENTRY_AUTH_TOKEN \
    DATABASE_URL=postgresql://build:build@localhost:5432/build \
    AUTH_SECRET=buildsecretbuildsecretbuildsecretbuild \
    AUTH_OIDC_ISSUER=https://auth.example.com \
    AUTH_OIDC_CLIENT_ID=build \
    AUTH_OIDC_CLIENT_SECRET=build \
    MEILI_HOST=http://localhost:7700 \
    MEILI_KEY=build \
    FILES_DIR=/tmp/files \
    WEB_PUSH_VAPID_PUBLIC_KEY=build-vapid-public-key-placeholder \
    WEB_PUSH_VAPID_PRIVATE_KEY=build-vapid-private-key-placeholder \
    WEB_PUSH_CONTACT_EMAIL=mailto:build@example.com \
    FORWARDEMAIL_API_KEY=build-forwardemail-key \
    FORWARDEMAIL_FROM_ADDRESS=build@example.com \
    ANTHROPIC_API_KEY=placeholder-build-time \
    pnpm build

# Next deliberately excludes public/ and .next/static from standalone output —
# server.js expects them to have been copied in. Without this the app boots and
# serves 200s while every asset and stylesheet 404s.
RUN cp -R public .next/standalone/ \
 && cp -R .next/static .next/standalone/.next/

RUN pnpm prune --prod

# Reduce the production tree to what the worker's entrypoints actually reach.
# Web does not use this tree — it runs from /app/web, its own standalone
# bundle — so `next`, the UI libraries and the build toolchain can all go.
# Roots are DERIVED from the import graph (scripts/worker-graph.mjs), the same
# source the lint:worker-graph guard checks against, so the two cannot disagree.
RUN node scripts/prune-worker-tree.mjs

# --- runtime stage: minimal, prod-only deps + source files for tsx worker ---
# Plain Alpine, not node:alpine. The runtime needs exactly one thing from the
# node image, the `node` binary, which is copied from `base` below: the same
# digest that ran `next build`, so runtime and build cannot disagree on version
# and Renovate's toolchain-versions group (node image + .nvmrc + engines + pnpm)
# still has a single Node reference to move. What this drops is npm, npx, the C
# headers, docker-entrypoint.sh, the unused `node` user and the NODE_VERSION env:
# none run in production, but npm's bundled dependency tree alone was 19 of the
# image's 31 trivy findings (6 of its 7 HIGH+CRITICAL). The image runs as root,
# as it did before. Alpine's own `nodejs-current` and the unofficial-builds musl
# tarball were evaluated and rejected; reasoning in the PR that introduced this.
FROM alpine:3.25.1@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e AS runtime
# apk pins: Alpine 3.25, extracted natively by Renovate's dockerfile manager
# (datasource `apk`) and looked up against the Alpine package index. The
# release line lives in renovate.json's `registryUrls` (`branch=v3.25`) and
# must move with the base image. That URL lists both main and community, which
# are merged in one lookup, so no per-package index override is needed.
# postgresql19-client provides pg_dump AND pg_restore for the worker's nightly
# DB backup job (worker/jobs/pg-dump.ts validates every dump with
# `pg_restore --list` before giving it its final name). pg_dump must be >= the
# server major; server is pgvector:pg19, matched. Bump postgresql<major>-client
# in lockstep with a server major upgrade. scripts/smoke-image.sh runs the job
# against PG_IMAGE, so a mismatch or a missing library fails the image smoke
# test.
#
# busybox, busybox-binsh and ssl_client are TEMPORARY pull-forward pins for
# CVE-2026-124747 (HIGH): alpine:3.25.1 ships them at 1.38.0-r9, fixed in r12.
# All three are pinned because the other two require busybox's exact version.
# Remove them once the base `alpine:` image ships busybox >= 1.38.0-r12: the
# apk-pin-satisfied issue flags when the base ships >= r12 (CI's pin check in
# build-image, kept in step by the apk-pin-issue job on main).
#
# libstdc++ and libgcc are node's shared libraries, and libatomic is too on
# x86_64 (aarch64 does not link it; it is installed on both to keep one list).
# node:alpine installed these implicitly; plain Alpine does not. libstdc++ would
# be needed even without node: sharp's addon links it. Found with `scanelf -n`
# over node, every *.node addon and the Prisma schema engine.
#
# Deliberately NOT installing vips/vips-heif. sharp does not use system libvips:
# it ships a prebuilt @img/sharp-libvips-linuxmusl-arm64 and its native binary
# resolves libvips-cpp.so to that bundled copy, never /usr/lib/libvips.so.42.
# The bundled build already carries HEIF, so `vips-heif` bought nothing either —
# verified via `sharp.versions` reporting vips 8.18.3 + heif 1.23.1 while the apk
# packages were 8.18.2. The two packages are ~2.7MB themselves but drag in
# glib/cairo/pango/libheif transitively, costing ~60MB of image for code that is
# never loaded. If HEIC input ever breaks, the fix is on the sharp side (check
# `sharp.format.heif.input.fileSuffix`) — re-adding these will not help.
RUN apk add --no-cache \
  busybox=1.38.0-r13 \
  busybox-binsh=1.38.0-r13 \
  curl=8.24.0-r0 \
  libatomic=15.2.0-r9 \
  libgcc=15.2.0-r9 \
  libstdc++=15.2.0-r9 \
  postgresql19-client=19.0-r1 \
  ssl_client=1.38.0-r13
COPY --from=base /usr/local/bin/node /usr/local/bin/node
# Line tripwire: node is a binary built on the `base` image's Alpine, so it must
# share this stage's release line. Compares major.minor of /etc/alpine-release
# across the two, then runs node: musl binds every symbol at load time, so
# `node --version` proves the binary's whole libstdc++/libgcc import set
# resolves here. Bind mounts leave nothing in a layer.
#
# The Alpine release line is written in three places that must move together:
# the runtime `FROM alpine:3.25.x`, the `base` stage's `node:…-alpine3.25`, and
# renovate.json's apk `branch=`. The two FROM tags move together in the :alpine
# preset's one `alpine line` PR and are checked against each other here.
# `branch=` is edited by hand on that same PR, along with the apk pins above,
# and is not checked: when stale, Renovate looks the pins up on the old line.
# (apk-arch-rerun.yml reads the line from this file's runtime FROM, so it needs
# no edit.)
RUN --mount=type=bind,from=base,source=/etc/alpine-release,target=/tmp/alpine-release.base \
    own="$(cut -d. -f1,2 /etc/alpine-release)" \
  && other="$(cut -d. -f1,2 /tmp/alpine-release.base)" \
  && if [ "$other" != "$own" ]; then \
    echo "base stage is Alpine $other but runtime is Alpine $own: move all three places together (see the tripwire comment)." >&2; \
    exit 1; \
  fi \
  && node --version
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# standalone's server.js binds localhost unless told otherwise, which would
# leave the HEALTHCHECK curl (and everything else outside the container)
# hitting a port nothing is listening on.
# NOTE: this shadows the conventional container-hostname variable. pino is
# unaffected (it reads os.hostname()), but anything keying off $HOSTNAME sees
# 0.0.0.0.
ENV HOSTNAME=0.0.0.0
ENV PORT=3000

# Production node_modules from build stage (after prune)
COPY --from=build /app/node_modules ./node_modules

# Web role: Next standalone bundle — server.js plus a file-traced node_modules
# holding only what the app imports. Under pnpm this tree reproduces its own
# .pnpm symlink structure; the links are relative and stay inside ./web, so it
# copies cleanly. Deliberately NOT merged into /app/node_modules: they are two
# independently-generated stores and merging them fails in subtle ways.
#
# Beware when debugging: Node resolves upward, so a package missing from
# web/node_modules silently resolves from /app/node_modules instead. Anything
# standalone failed to trace still works today and breaks only once
# /app/node_modules is pruned. scripts/smoke-image.sh probes / for a real
# dynamic render rather than just /api/health for exactly this reason.
COPY --from=build /app/.next/standalone ./web

# Prisma schema, migrations, and config (needed for prisma migrate deploy at startup)
COPY --from=build /app/prisma ./prisma
COPY --from=build /app/prisma.config.ts ./prisma.config.ts

# Worker source (run via tsx, no compile step)
COPY --from=build /app/worker ./worker
COPY --from=build /app/lib ./lib
COPY --from=build /app/auth.config.ts ./auth.config.ts
COPY --from=build /app/tsconfig.json ./tsconfig.json

# Manifests
COPY --from=build /app/package.json ./package.json

# Re-declare GIT_SHA in this stage; placed AFTER all COPYs so only this final
# tiny layer rebuilds per commit (the COPY layers stay cached as long as the
# build stage's outputs are unchanged for the same SHA).
ARG GIT_SHA=unknown
ENV GIT_SHA=$GIT_SHA

# Static OCI labels (the dynamic ones — revision, version, created — are
# applied at the manifest level by docker/metadata-action in CI).
LABEL org.opencontainers.image.title="house-manager" \
      org.opencontainers.image.description="Self-hosted PWA for household record-keeping." \
      org.opencontainers.image.authors="Oliver Wine <ow@mroliverwine.com>" \
      org.opencontainers.image.vendor="owine" \
      org.opencontainers.image.source="https://github.com/owine/house-manager" \
      org.opencontainers.image.documentation="https://github.com/owine/house-manager#readme" \
      org.opencontainers.image.revision=$GIT_SHA

EXPOSE 3000

# One healthcheck serves both roles: web answers /api/health from Next.js and
# the worker answers the identical path from worker/health-server.ts. Both bind
# 3000, which does not collide because each container has its own network
# namespace, and compose publishes only web's. That is what lets a single line
# here be correct for both services — no role detection, no env var, and no
# change required in the deployment compose.
#
# start-period covers web's `db:deploy && db:seed` on boot; failures inside it
# do not count toward retries.
#
# NOTE: this cannot detect a container that crashes during boot — Docker only
# probes running containers, so a crash-looping container never leaves
# `starting` and never reports `unhealthy`. Whatever consumes this must treat
# *anything but healthy* as down, or it will miss exactly the failure that
# prompted this healthcheck in the first place.
#
# Shell form is required for `|| exit 1`. DL3025's signal-handling concern is
# about CMD/ENTRYPOINT running as PID 1, which a HEALTHCHECK probe never is.
# hadolint ignore=DL3025
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
  CMD curl -fsS http://localhost:3000/api/health || exit 1

# `next start` no longer exists in this image — standalone ships its own
# server. Production compose must change its command in the same window; see
# docs/superpowers/specs/2026-08-11-docker-image-size-design.md
# § Production compose handoff.
CMD ["node", "web/server.js"]
