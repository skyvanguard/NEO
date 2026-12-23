import { fileURLToPath } from 'node:url'
import { defineConfig } from 'tsdown'

/**
 * Build the provider and the container entry as separate bundles. `lib/index.js` is the part that
 * runs in the NEO process and imports its workspace dependencies by name. `lib/bin.js` is the one
 * file the two containers run: it embeds the address deny-list of `@neo/web-fetch-http`, taken from
 * the JavaScript the TypeScript build emitted so that this bundle does not depend on the order in
 * which the workspace's packages are bundled, and it leaves `playwright-core` external, which only
 * the render image installs.
 */
export default defineConfig([
  {
    entry: ['lib/types/index.js', 'lib/types/invariant.js'],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
  },
  {
    entry: ['lib/types/bin.js'],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    alias: {
      '@neo/web-fetch-http/address': fileURLToPath(new URL('../web-fetch-http/lib/types/address.js', import.meta.url)),
    },
    deps: {
      alwaysBundle: ['@neo/web-fetch-http/address'],
      neverBundle: ['playwright-core'],
    },
    outputOptions: { codeSplitting: false },
  },
])
