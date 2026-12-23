# The render service: the official Playwright image at a pinned release, by digest, plus the
# browser driver at the same release and the service bundle. Nothing is compiled here.
#
# Build context: the package directory (see ../.dockerignore), after `pnpm run build:lib`.
ARG PLAYWRIGHT_IMAGE=mcr.microsoft.com/playwright:v1.66.1-noble@sha256:6e51ecafc37cbc4a35e851b5610767561f89e7f0de7d2e91032b74a24f854199
FROM ${PLAYWRIGHT_IMAGE}

LABEL neo-browser.component="render"

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

WORKDIR /app

# The driver's version and integrity hash are in the lockfile; no install script runs.
COPY docker/render-package.json ./package.json
COPY docker/render-package-lock.json ./package-lock.json
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force

COPY lib/bin.js ./service.mjs

# Fail the build, not the first render, when a piece is missing: the bundle must load with only
# the driver beside it (an unknown mode exits 64 once every import resolved), and the driver must
# find the browser build this image carries (a driver of another release looks for another build).
RUN node service.mjs check; test $? -eq 64
RUN node -e "const { existsSync } = require('node:fs'); const path = require('playwright-core').chromium.executablePath(); if (!existsSync(path)) { console.error('no browser at ' + path); process.exit(1) }"

# Overridden at run time with the uid that owns the socket directory; never root.
USER 1000:1000

ENTRYPOINT ["node", "/app/service.mjs"]
CMD ["render"]
