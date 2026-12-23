# The egress proxy: Node on Alpine at a pinned release, by digest, plus the service bundle. The
# bundle has no dependency, so nothing is installed.
#
# Build context: the package directory (see ../.dockerignore), after `pnpm run build:lib`.
ARG NODE_IMAGE=node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
FROM ${NODE_IMAGE}

LABEL neo-browser.component="proxy"

ENV NODE_ENV=production

WORKDIR /app

COPY lib/bin.js ./service.mjs

# The bundle must load with nothing beside it: an unknown mode exits 64 once every import resolved.
RUN node service.mjs check; test $? -eq 64

USER 65534:65534

ENTRYPOINT ["node", "/app/service.mjs"]
CMD ["proxy"]
