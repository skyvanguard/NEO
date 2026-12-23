import { defineConfig } from 'tsdown'

/**
 * Build the provider and the address deny-list as separate bundles. `lib/address.js` has no
 * import, and stays that way only when it is its own single-entry bundle: built beside the index
 * it would share a chunk with it. The egress proxy of `@neo/web-fetch-browser` embeds that file in
 * the bundle its container runs, where the provider's HTTP client is not installed.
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
    entry: ['lib/types/address.js'],
    outDir: 'lib',
    format: ['esm'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
  },
])
