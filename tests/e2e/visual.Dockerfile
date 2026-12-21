# Derived Playwright image for the visual regression run.
#
# Bakes linux-native node_modules + the generated Prisma client into /work so
# the container can `pnpm exec playwright test` against the host dev server
# without npm-resolving or compiling anything at test time. The host bind-mount
# in run-visual.sh layers the repo source over /work, but masks
# /work/node_modules with an anonymous volume so the image's linux modules win
# over the host's darwin modules.
#
# Rebuild trigger: pnpm-lock.yaml change OR prisma/schema.prisma change.
FROM mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199
WORKDIR /work
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# pnpm comes from npm, not corepack. The Playwright image moved to Node 26, and
# Node 25 stopped bundling corepack, so `corepack enable` exited 127 and broke
# every visual run (same cause as the main Dockerfile; see its pnpm comment).
#
# The version is read from package.json "packageManager" rather than pinned in
# an ARG the way the main Dockerfile does it. The preset's pnpm customManagers
# match /(^|/)Dockerfile[^/]*$/, which does not match visual.Dockerfile, so a
# pin here would be invisible to Renovate and drift silently (the #171 -> #323
# failure). Reading packageManager also keeps the exact-match rule: on a
# mismatch pnpm would self-switch versions mid-install. It IS an exact pin
# (pnpm@x.y.z); hadolint just can't evaluate the $(...) to see that.
# hadolint ignore=DL3016
RUN npm install --global "$(node -p "require('./package.json').packageManager")"
COPY prisma ./prisma
RUN pnpm install --frozen-lockfile && pnpm exec prisma generate
