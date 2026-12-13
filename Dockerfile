# syntax=docker/dockerfile:1.7
# One image, several processes. The command selects which one runs:
#
#   docker run pivot api       the dashboard and its API (never exposed to the internet)
#   docker run pivot public    landing pages, tracked links, sign-ups, webhooks (the only public part)
#   docker run pivot worker    runs the stages; start as many as you need
#   docker run pivot migrate   applies migrations and exits
#   docker run pivot serve     all of it in one process (small installs)
#
# Any other `pivot` command works the same way, e.g. `docker run pivot list`.
# See docs/DEPLOY.md.

ARG NODE_VERSION=22

# ---- the dashboard UI ------------------------------------------------------
# The UI imports the server's row types (src/core/types.ts) and its build config is
# typed against the root's @types/node, so it is built inside the whole tree
# with the root's dependencies installed, as on a developer's machine.
FROM node:${NODE_VERSION}-bookworm-slim AS web
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --no-audit --no-fund
COPY web/package.json web/package-lock.json ./web/
RUN --mount=type=cache,target=/root/.npm npm --prefix web ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
COPY examples ./examples
COPY web ./web
RUN npm --prefix web run build

# ---- production dependencies -----------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# Company in a Box runs its TypeScript with tsx, so tsx must be in the image. While tsx is
# listed under devDependencies, a production-only install leaves it out; in
# that case install everything at the locked versions and remove the tools
# that are only for development. Once tsx is a dependency the first command is
# enough and the fallback never runs.
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --no-audit --no-fund \
 && if [ ! -x node_modules/.bin/tsx ]; then \
      npm ci --no-audit --no-fund \
   && rm -rf node_modules/typescript node_modules/@types node_modules/.bin/tsc node_modules/.bin/tsserver; \
    fi \
 && test -x node_modules/.bin/tsx

# ---- the image that runs ---------------------------------------------------
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4747 \
    PUBLIC_PORT=4748 \
    PIVOT_DATA_DIR=/data \
    NPM_CONFIG_UPDATE_NOTIFIER=false
WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY bin ./bin
COPY migrations ./migrations
COPY playbooks ./playbooks
COPY examples ./examples
COPY src ./src
COPY --from=web /app/web/dist ./web/dist

# The entrypoint records which process this container is, so the health check
# knows whether there is an HTTP port to ask. Node is PID 1's direct child
# under `--init`, or PID 1 itself: either way SIGTERM reaches it and the
# process shuts down cleanly (a worker finishes or releases its jobs).
COPY --chmod=755 <<'SH' /usr/local/bin/pivot-entrypoint
#!/bin/sh
set -e
echo "${1:-serve}" > /tmp/pivot-role 2>/dev/null || true
exec node --import tsx /app/src/cli.ts "$@"
SH

# Healthy means: an HTTP role answers /healthz on its port. A worker has no
# port; it is healthy while its process runs (watch the queue in /metrics for
# whether it is keeping up).
COPY --chmod=755 <<'SH' /usr/local/bin/pivot-healthcheck
#!/bin/sh
role="$(cat /tmp/pivot-role 2>/dev/null || echo serve)"
case "$role" in
  api|serve) port="${PORT:-4747}" ;;
  public) port="${PUBLIC_PORT:-4748}" ;;
  # A worker has no port, and one-off commands (migrate, list, ...) do not serve.
  *) kill -0 1; exit $? ;;
esac
exec node -e "fetch('http://127.0.0.1:' + process.argv[1] + '/healthz', { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" "$port"
SH

# Not root. /data holds the embedded database when no DATABASE_URL is set;
# playbooks are written when a person approves a playbook change.
RUN mkdir -p /data /app/companies \
 && chown -R node:node /data /app/playbooks /app/companies
USER node
VOLUME ["/data"]
EXPOSE 4747 4748

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 CMD ["pivot-healthcheck"]
ENTRYPOINT ["pivot-entrypoint"]
CMD ["serve"]
