import { defineConfig } from 'tsdown'

/**
 * Build the index and the extraction worker as separate single-entry bundles. The sibling
 * `worker.cjs` is loaded by file path and is CommonJS, like the repository's other worker
 * entries. It embeds the extraction libraries rather than requiring them by name: `defuddle/node`
 * declares no `require` export condition, so a CommonJS file cannot load it, and a self-contained
 * worker resolves no module at spawn time. linkedom's optional `canvas` peer stays external; it
 * is not installed and linkedom falls back when the require fails.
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
    entry: ['lib/types/worker.js'],
    outDir: 'lib',
    format: ['cjs'],
    platform: 'node',
    target: 'es2024',
    fixedExtension: false,
    dts: false,
    clean: false,
    deps: {
      alwaysBundle: [/^defuddle(\/|$)/, 'htmlparser2', 'linkedom', 'turndown', '@joplin/turndown-plugin-gfm'],
      neverBundle: ['canvas'],
    },
  },
])
