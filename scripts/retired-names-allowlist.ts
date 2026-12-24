/**
 * The occurrences of a retired name that `verify-retired-names` accepts.
 *
 * An entry is legitimate only when the old spelling has to stay: a compatibility
 * read of data written before the rename (with its test and documentation), an
 * identifier a third party owns, persisted data, provenance, or frozen history.
 * Everything else is renamed instead of listed here. Reasons describe the old
 * names without spelling them, so this file needs no entry of its own.
 * @module scripts/retired-names-allowlist
 */

/** A file, or a directory prefix ending in `/`, whose paths and content are not checked. */
interface RetiredNamePathAllowance {
  /** Repository-relative file path, or a directory prefix ending in `/`. */
  path: string
  /** Why nothing under the path can be renamed, in one line. */
  reason: string
}

/** A file that keeps an exact number of occurrences. */
export interface RetiredNameCountAllowance {
  /** Repository-relative file path. */
  file: string
  /** Occurrences in the file's content plus those in its own path. More and fewer both fail. */
  count: number
  /** Why these occurrences keep the old spelling, in one line. */
  reason: string
}

/** Everything the retired-name gate accepts. */
export interface RetiredNameAllowlist {
  /** Paths exempt as a whole. */
  paths: readonly RetiredNamePathAllowance[]
  /** Files held to an exact occurrence count. */
  counts: readonly RetiredNameCountAllowance[]
}

const FORK_PROVENANCE = 'fork provenance: names the upstream project this repository was cut from'
const MANIFEST_SECTION = 'pre-rename package.json section, still read when the current section does not declare the role'
const STORAGE_KEYS = 'pre-rename browser storage keys, adopted once into the current keys'
const THEME_PREFIXES = 'pre-rename CSS custom-property prefixes a theme override may still use; rewritten to the current ones'
const PROVIDER_ID = 'provider id owned by the third-party model catalog; listed to keep it out of the offered providers'
const EVENT_TYPE = 'persisted event type of a removed provider: old session logs carry it and must keep opening'
const REGISTRY_NAME = 'pre-rename default registry name, still registered so rows written against it keep resolving'
const SESSION_ROOT = 'pre-rename session directory, used while the current one does not exist'
const MEMORY_FILE = 'pre-rename memory graph file, served while the current one does not exist'
const STALE_EXECUTABLE = 'executable name a pre-rename build may have left in a checkout; kept out of git and of packages'
const HOOK_INSTALL = 'pre-rename hook directory, marker and lock names: an existing install is detected and migrated'
const ACL_LOCK = 'lock directory shared with pre-rename builds: two builds on one host must contend on the same lock'
const ARCHIVE_LINK = 'link to a note in the sealed archive, whose file name keeps its pre-rename spelling'

/** The allowlist `verify-retired-names` enforces on this repository. */
export const RETIRED_NAME_ALLOWLIST: RetiredNameAllowlist = {
  paths: [
    { path: 'LICENSE', reason: 'copyright line of the upstream licence, which must be preserved verbatim' },
    { path: 'THIRD_PARTY_NOTICES.md', reason: 'generated notices: upstream repository URLs of the vendored packages' },
    { path: 'pnpm-lock.yaml', reason: 'integrity hashes are random base64 and can spell any three letters' },
    { path: '.agents/notes/archived/', reason: 'hash-sealed archive of frozen Agent Notes; its content and file names never change' },
    { path: 'scripts/verify-retired-names.ts', reason: 'the gate: its patterns are the retired spellings' },
    { path: 'scripts/verify-retired-names.spec.ts', reason: 'the gate\'s tests: their fixtures are the retired spellings' },
  ],
  counts: [
    { file: 'AGENTS.md', count: 3, reason: FORK_PROVENANCE },
    { file: 'CONTRIBUTING.md', count: 3, reason: FORK_PROVENANCE },
    { file: 'README.md', count: 3, reason: FORK_PROVENANCE },
    { file: 'packages/context/progress-updates/README.md', count: 1, reason: 'port provenance: names the upstream project and commit' },
    { file: 'packages/context/progress-updates/src/index.ts', count: 1, reason: 'port provenance: names the upstream project and commit' },
    { file: 'vendor/README.md', count: 7, reason: 'provenance manifest: source repository URLs of the vendored packages' },
    { file: 'vendor/hmr/src/index.ts', count: 1, reason: 'modification marker in vendored source, signed with the upstream project name' },

    { file: 'apps/cli/reference/README.md', count: 1, reason: MANIFEST_SECTION },
    { file: 'apps/cli/src/plugin.ts', count: 1, reason: MANIFEST_SECTION },
    { file: 'apps/cli/tests/built-bin.e2e.ts', count: 17, reason: `test: ${MANIFEST_SECTION}` },
    { file: 'packages/boot/app-boot/README.md', count: 5, reason: `${MANIFEST_SECTION}; also names the ${STORAGE_KEYS}` },
    { file: 'packages/boot/app-boot/src/profile.ts', count: 14, reason: `${MANIFEST_SECTION}; its generated package name is migrated` },
    { file: 'packages/boot/app-boot/tests/profile.spec.ts', count: 42, reason: `test: ${MANIFEST_SECTION}` },
    { file: 'packages/client/modules/README.md', count: 1, reason: MANIFEST_SECTION },
    { file: 'packages/client/modules/src/index.ts', count: 6, reason: MANIFEST_SECTION },
    { file: 'packages/client/modules/tests/node-half.client.spec.ts', count: 12, reason: `test: ${MANIFEST_SECTION}` },
    { file: 'packages/typert/generator/README.md', count: 1, reason: MANIFEST_SECTION },
    { file: 'packages/typert/generator/src/analyzer.ts', count: 3, reason: MANIFEST_SECTION },
    { file: 'packages/typert/generator/tests/type-model.spec.ts', count: 4, reason: `test: ${MANIFEST_SECTION}` },

    { file: 'packages/client/runtime/src/client/contract/store.ts', count: 4, reason: STORAGE_KEYS },
    { file: 'packages/client/runtime/tests/store.client.spec.ts', count: 15, reason: `test: ${STORAGE_KEYS}` },
    { file: 'packages/client/runtime/tests/sessions-service.client.spec.ts', count: 2, reason: `test: ${STORAGE_KEYS}` },
    { file: 'apps/web/tests/storage-key-migration.e2e.ts', count: 10, reason: `test: ${STORAGE_KEYS}` },

    { file: 'packages/client/ui-theme/src/client/index.ts', count: 11, reason: THEME_PREFIXES },
    { file: 'packages/client/ui-theme/tests/theme.client.spec.ts', count: 16, reason: `test: ${THEME_PREFIXES}` },

    { file: 'packages/llm/llm-pi-ai/src/catalog.ts', count: 3, reason: PROVIDER_ID },
    { file: 'packages/llm/llm-pi-ai/tests/catalog.spec.ts', count: 7, reason: `test: ${PROVIDER_ID}` },
    { file: 'packages/session/session-persistence/src/coordinator.ts', count: 1, reason: EVENT_TYPE },
    { file: 'packages/session/session-persistence/tests/coordinator-contract.ts', count: 2, reason: `test: ${EVENT_TYPE}` },

    { file: 'packages/subagent/subagent-sdk/README.md', count: 4, reason: REGISTRY_NAME },
    { file: 'packages/subagent/subagent-sdk/src/index.ts', count: 4, reason: REGISTRY_NAME },
    { file: 'packages/subagent/subagent-sdk/tests/subagent-sdk.spec.ts', count: 15, reason: `test: ${REGISTRY_NAME}` },

    { file: 'packages/e2b/fs-e2b/src/index.ts', count: 1, reason: 'pre-rename file-version metadata key, read for files an earlier build committed' },
    { file: 'packages/e2b/fs-e2b/tests/filesystem.spec.ts', count: 2, reason: 'test: pre-rename file-version metadata key is still read' },
    { file: 'packages/sandbox/sandbox-windows-acl/src/acl.ts', count: 2, reason: ACL_LOCK },
    { file: 'packages/sandbox/sandbox-windows-acl/tests/acl.spec.ts', count: 1, reason: `test header: ${ACL_LOCK}` },

    { file: 'examples/jsonrpc-agent/minimal.py', count: 2, reason: SESSION_ROOT },
    { file: 'python/sdk/tests/test_minimal_example.py', count: 6, reason: `test: ${SESSION_ROOT}` },
    { file: 'examples/mcp-memory/README.md', count: 1, reason: MEMORY_FILE },
    { file: 'examples/mcp-memory/mcp-reference-memory.cordis.yml', count: 2, reason: MEMORY_FILE },
    { file: 'apps/cli/tests/memory-mcp-configs.spec.ts', count: 2, reason: `test: ${MEMORY_FILE}` },

    { file: '.gitignore', count: 1, reason: STALE_EXECUTABLE },
    { file: 'python/sdk-runtime/pyproject.toml', count: 1, reason: STALE_EXECUTABLE },
    { file: 'scripts/build-python-release.py', count: 1, reason: STALE_EXECUTABLE },
    { file: 'python/sdk/tests/test_release_version.py', count: 1, reason: `test: ${STALE_EXECUTABLE}` },

    { file: 'scripts/install-lefthook.mjs', count: 4, reason: HOOK_INSTALL },
    { file: 'scripts/install-lefthook.spec.ts', count: 10, reason: `test: ${HOOK_INSTALL}` },
    { file: 'scripts/wine-windows-gates.sh', count: 4, reason: 'pre-rename environment variables, read when the current ones are unset; the script has no test' },
    { file: 'patches/node-pty@1.1.0.patch', count: 4, reason: 'dependency patch: reads the pre-rename environment variable when the current one is unset; no test covers the fallback' },

    { file: '.agents/notes/implemented/architecture/2026-07-29-neo-source-launch-tsx-esm.md', count: 2, reason: ARCHIVE_LINK },
    { file: '.agents/notes/implemented/architecture/2026-08-09-headless-direct-core-entry-point.md', count: 1, reason: ARCHIVE_LINK },
    { file: '.agents/notes/implemented/bug-fix/2026-07-30-source-checkout-workdir-distinction.md', count: 1, reason: ARCHIVE_LINK },
    { file: '.agents/notes/implemented/simplification/2026-08-04-remove-tui-package.md', count: 1, reason: ARCHIVE_LINK },
    { file: '.agents/notes/rejected/simplification/2026-07-26-dependency-swaps-rejected-by-nih-audit.md', count: 1, reason: ARCHIVE_LINK },
    { file: '.agents/notes/implemented/architecture/2026-08-06-app-owned-command-line.md', count: 1, reason: 'URL of a third-party repository, under the organization name its owner chose' },
    { file: '.agents/notes/implemented/architecture/2026-07-30-web-config-plane.md', count: 1, reason: 'decision record: quotes the provider id the third-party model catalog owns' },
    { file: '.agents/notes/implemented/feature/2026-08-08-pi-ai-per-model-reasoning-declarations.md', count: 1, reason: 'decision record: quotes the reasoning dialect name the third-party model catalog owns' },
    { file: '.agents/notes/implemented/architecture/2026-08-11-repository-naming-contract-and-rename-ledger.md', count: 1, reason: `rename ledger: ${REGISTRY_NAME}` },
    { file: '.agents/notes/implemented/process/2026-07-27-worktree-local-lefthook.md', count: 7, reason: `decision record: ${HOOK_INSTALL}` },
    { file: '.agents/notes/implemented/simplification/2026-11-27-remove-vendor-web-search-provider.md', count: 1, reason: `removal record: ${EVENT_TYPE}` },
  ],
}
