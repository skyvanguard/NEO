/**
 * Profile discovery, initialization, and patch-layer composition for the
 * `neo --profile` launcher family.
 *
 * A profile is a directory under `$NEO_HOME/profiles/<name>` holding a
 * `package.json` (out-of-tree plugin dependencies plus the profile manifest
 * `neo.profile` with its ordered `bundles` list) and a `cordis.patch.yml`
 * (the user's own patch layer, applied after every bundle layer). Bundles are
 * npm packages whose manifest declares
 * `"neo": { "bundle": { "patch": "./cordis.patch.yml" } }`; the tree is
 * composed by applying each bundle's patch list in `neo.profile.bundles` order over
 * an empty entry list, then the profile's own patches, then any launcher
 * layers (`--patch` files and flag-derived patches). Manifests written before
 * the NEO rename carry the same section under `dsh`; each role (`profile`,
 * `bundle`, any other consumer's key) is read from `neo` and, where `neo` does
 * not declare it, from `dsh`. The launcher's manifest writes store the resolved
 * section under `neo` and drop `dsh`.
 *
 * Module resolution is two-anchor by construction: a bundle name resolves
 * first from the NEO installation (the launcher's own package), then from the
 * profile directory. The Loader's `baseUrl` is the profile directory, whose
 * `node_modules` pnpm manages for out-of-tree plugins, while the maintained
 * flat fallback directory `$NEO_HOME/profiles/node_modules` (one symlink per
 * package the installation's app and bundles depend on) makes every in-box
 * plugin Node-resolvable from any profile through the ordinary parent-walk.
 * @module @neo/app-boot/profile
 */

import { createRequire } from 'node:module'
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { EntryOptions } from '@neo/cordis-plugin-loader'
import { applyEntryPatches, type PatchOptions } from '@neo/cordis-plugin-include'
import { resolveNeoHome } from '@neo/home-paths'
import { loadOverlayPatches } from './index.ts'

/** Directory under the Harness home holding every profile. */
export const PROFILES_DIR = 'profiles'

/** The user patch layer inside a profile directory (hot-reloaded on long-lived surfaces). */
export const PROFILE_PATCH_FILENAME = 'cordis.patch.yml'

/** The bundle half of the `neo` manifest section: what a bundle package exports. */
export interface NeoBundleManifest {
  /** The patch layer this bundle exports, relative to its package root. */
  patch: string
}

/** The profile half of the `neo` manifest section: what a profile directory composes. */
export interface NeoProfileManifest {
  /** Ordered bundle layer list (package names). */
  bundles?: string[]
}

/**
 * The profile-launcher slice of the `neo`-owned package.json section. A
 * manifest may declare both roles; other consumers own additional keys.
 */
export interface NeoManifestSection {
  /** Bundle metadata consumed by the profile launcher. */
  bundle?: NeoBundleManifest
  /** Profile metadata consumed by the profile launcher. */
  profile?: NeoProfileManifest
}

/** The slice of package.json both profiles and bundles use. */
export interface ProfileManifest {
  name?: string
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  neo?: NeoManifestSection
  /**
   * The pre-rename spelling of `neo`. A role it declares is read when `neo`
   * does not declare that role; see {@link neoManifestSection}.
   */
  dsh?: NeoManifestSection
}

/**
 * The roles one manifest section declares. The section is file data: anything
 * but an object with fields declares none (an array too, whose indexes would
 * otherwise pass for roles and be stored by the next rewrite), and a role set
 * to null counts as not declared. The role values keep the trust of the
 * manifest's own parse type: each reader checks the role it uses.
 */
function declaredRoles(section: unknown): NeoManifestSection {
  if (section === null || typeof section !== 'object' || Array.isArray(section)) return {}
  return Object.fromEntries(Object.entries(section).filter(([, value]) => value !== undefined && value !== null))
}

/**
 * The section the launcher reads. Roles resolve one by one,
 * `neo.<role> ?? dsh.<role>`: a manifest written before the NEO rename carries
 * the section under `dsh`, and a `neo` section that is empty or declares only
 * another role must not hide what `dsh` still declares. Within one role `neo`
 * wins whole; nothing is merged below it.
 * @param manifest - a profile or bundle package.json.
 * @returns the resolved section, or undefined when no role is declared.
 */
export function neoManifestSection(manifest: ProfileManifest): NeoManifestSection | undefined {
  // The pre-rename section first, so the current one overrides it role by role.
  const section = { ...declaredRoles(manifest.dsh), ...declaredRoles(manifest.neo) }
  return Object.keys(section).length === 0 ? undefined : section
}

/** Whether a value read from a manifest is a list of package names. */
function isPackageNameList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(entry => typeof entry === 'string')
}

/** Whether a value read from a manifest is an object with fields: no primitive, no array. */
function isManifestObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * A profile manifest's bundle layer list, checked as file data before use: the
 * resolved `profile` role must be an object and its `bundles` an array of
 * package names. A role of another type is refused, not read as "no list":
 * that would boot an empty tree without an error, and the next rewrite
 * ({@link withProfileBundles}) would spread the value into the stored role.
 * @param binName - the diagnostic prefix on the thrown error.
 * @param dir - the profile directory, to name the manifest in the error.
 * @param manifest - the profile manifest.
 * @returns a copy of the list; empty when the manifest declares none.
 */
export function profileBundles(binName: string, dir: string, manifest: ProfileManifest): string[] {
  const profile: unknown = neoManifestSection(manifest)?.profile
  if (profile === undefined) return []
  // Name the file and the key, never the content.
  const subject = `${binName}: profile manifest ${join(dir, 'package.json')}`
  const key = `${declaredRoles(manifest.neo).profile === undefined ? 'dsh' : 'neo'}.profile`
  if (!isManifestObject(profile)) throw new Error(`${subject} must hold an object at ${key}`)
  const { bundles } = profile
  if (bundles === undefined || bundles === null) return []
  if (!isPackageNameList(bundles)) {
    throw new Error(`${subject} must hold an array of package names at ${key}.bundles`)
  }
  return [...bundles]
}

/**
 * Copy a profile manifest with `bundles` as its layer list, stored under
 * `neo`. The stored section is the resolved one ({@link neoManifestSection}),
 * so a role only the pre-rename `dsh` section declared moves to `neo` with it.
 * `dsh` is then dropped, and the generated pre-rename package name
 * `dsh-profile-<dir>` becomes `neo-profile-<dir>`. Every other field,
 * including a user-chosen name, is kept.
 * @param dir - the profile directory, whose basename the generated name uses.
 * @param manifest - the manifest being rewritten.
 * @param bundles - the layer list to store.
 * @returns the rewritten manifest.
 */
export function withProfileBundles(
  dir: string, manifest: ProfileManifest, bundles: readonly string[],
): ProfileManifest {
  const section = neoManifestSection(manifest)
  const { dsh: _legacy, ...current } = manifest
  return {
    ...current,
    ...current.name === `dsh-profile-${basename(dir)}` ? { name: profilePackageName(dir) } : {},
    neo: { ...section, profile: { ...section?.profile, bundles: [...bundles] } },
  }
}

/** The package name {@link initProfile} gives a profile manifest. */
function profilePackageName(dir: string): string {
  return `neo-profile-${basename(dir)}`
}

/** One resolved bundle layer of a profile. */
export interface ProfileLayer {
  /** The bundle's package name, as listed in `neo.profile.bundles`. */
  packageName: string
  /** Absolute directory of the resolved bundle package. */
  packageDir: string
  /** Absolute path of the bundle's patch file. */
  patchPath: string
  /** The parsed patch list. */
  patches: PatchOptions[]
}

/** A loaded profile: resolved bundle layers plus the user's own patch layer. */
export interface Profile {
  /** The profile name (its directory basename). */
  name: string
  /** Absolute profile directory. */
  dir: string
  /** Bundle layers in `neo.profile.bundles` order. */
  layers: ProfileLayer[]
  /** Absolute path of the profile's own patch file. */
  patchPath: string
  /** The profile's own patches; empty when the file is absent. */
  patches: PatchOptions[]
}

/**
 * Resolve a profile's directory under the Harness home.
 * @param name - the profile name (`neo --profile <name>`).
 * @param home - the Harness home; defaults to {@link resolveNeoHome}.
 * @returns the absolute profile directory (which may not exist yet).
 */
export function resolveProfileDir(name: string, home: string = resolveNeoHome()): string {
  if (name === '' || name.includes('/') || name.includes('\\') || name === '.' || name === '..'
    // The launcher-maintained flat module fallback lives at this sibling path.
    || name === 'node_modules') {
    throw new Error(`neo: invalid profile name ${JSON.stringify(name)}`)
  }
  return join(home, PROFILES_DIR, name)
}

/** The shipped profile templates auto-initialized on first use, by name. */
export const PROFILE_TEMPLATES: Record<string, readonly string[]> = {
  web: ['@neo/base', '@neo/web-app'],
  headless: ['@neo/base', '@neo/headless'],
}

/** Installation-owned bundle tuples normalized to the shipped template. */
const INSTALLATION_OWNED_PROFILE_TUPLES: Record<string, readonly string[]> = {
  headless: ['@neo/base', '@neo/web-app', '@neo/headless'],
}

/** The bundle list a `neo plugin` init uses for a name with no shipped template. */
export const DEFAULT_PROFILE_BUNDLES: readonly string[] = ['@neo/base']

const PROFILE_PATCH_TEMPLATE = `# Your patch layer for this NEO profile, applied after every bundle layer:
# a top-level YAML array of loader patch entries (id-targeted config
# overrides, disables, and insert lists; \`!!js\` expressions allowed).
[]
`

// The hoisted linker gives out-of-tree plugins a flat node_modules whose
// missing peers (cordis and friends) fall through to the healed
// profiles/node_modules installation fallback, so every plugin shares the
// installation's single cordis instance instead of a duplicate. pnpm ≥10
// reads its settings from pnpm-workspace.yaml, not .npmrc.
const PROFILE_PNPM_WORKSPACE = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
`

/**
 * Initialize a profile directory: manifest, empty user patch layer, and the
 * pnpm settings out-of-tree plugins need. Existing files are never touched,
 * so re-running is a no-op on an initialized profile.
 * @param dir - the profile directory from {@link resolveProfileDir}.
 * @param bundles - the initial `neo.profile.bundles` layer list.
 */
export function initProfile(dir: string, bundles: readonly string[]): void {
  mkdirSync(dir, { recursive: true })
  const manifestPath = join(dir, 'package.json')
  if (!existsSync(manifestPath)) {
    const manifest: ProfileManifest & { private: boolean } = {
      name: profilePackageName(dir),
      private: true,
      dependencies: {},
      neo: { profile: { bundles: [...bundles] } },
    }
    writeFileSync(manifestPath, JSON.stringify(manifest, undefined, 2) + '\n')
  }
  const patchPath = join(dir, PROFILE_PATCH_FILENAME)
  if (!existsSync(patchPath)) writeFileSync(patchPath, PROFILE_PATCH_TEMPLATE)
  const workspacePath = join(dir, 'pnpm-workspace.yaml')
  if (!existsSync(workspacePath)) writeFileSync(workspacePath, PROFILE_PNPM_WORKSPACE)
}

/** Ensure `link` is a symlink to `target`, replacing a wrong or dangling link; a real directory throws. */
function ensureSymlink(link: string, target: string): void {
  let stat
  try {
    stat = lstatSync(link)
  } catch {
    // Missing link (first run) — created below. Any other lstat failure on a
    // path we just created the parent of would resurface on symlinkSync.
    stat = undefined
  }
  if (stat !== undefined) {
    if (!stat.isSymbolicLink()) {
      throw new Error(`neo: ${link} exists and is not a symlink; remove it so neo can manage the installation fallback`)
    }
    if (readlinkSync(link) === target) return
    // unlink deletes the reparse point itself on Windows too; rmSync treats a
    // junction as a directory and throws EISDIR unless recursive.
    unlinkSync(link)
  }
  try {
    symlinkSync(target, link, 'junction')
  } catch (error) {
    // Concurrent launches heal the same fallback; losing the race to a
    // process writing the identical link is success, anything else is not.
    // The window between the lstat miss above and this write cannot be
    // staged deterministically from the public API.
    /* v8 ignore next 4 */
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST'
      || !lstatSync(link).isSymbolicLink() || readlinkSync(link) !== target) {
      throw error
    }
  }
}

/**
 * Maintain the flat module fallback `$NEO_HOME/profiles/node_modules`: one
 * symlink per package in the NEO app's resolvable dependency CLOSURE (BFS
 * over `dependencies` from the app manifest), each resolved from its own
 * real location. Node's parent-directory walk from any profile finds this
 * directory after the profile's own `node_modules`, so every in-box plugin
 * resolves without pnpm ever managing it — the exact "bundles come from the
 * installation" contract. The closure (not just direct dependencies) is
 * required for out-of-tree plugins: their peer dependencies name Service
 * Definition packages (`@neo/compaction`, `@neo/invariants`, ...) that the app
 * reaches only through its Service Provider packages. Symlinked packages
 * resolve their own dependencies from their real directories (Node's default
 * symlink-following), so each package needs only its one flat link.
 * Idempotent: correct links are kept and moved installations are
 * re-pointed; a stale link to a vanished package stays until its name is
 * reused (dangling links are invisible to resolution).
 * @param installAnchor - absolute path of the NEO app's package.json.
 * @param home - the Harness home; defaults to {@link resolveNeoHome}.
 */
export function healProfilesModuleFallback(installAnchor: string, home: string = resolveNeoHome()): void {
  const profilesDir = join(home, PROFILES_DIR)
  const modulesDir = join(profilesDir, 'node_modules')
  mkdirSync(modulesDir, { recursive: true })
  const appManifest = JSON.parse(readFileSync(installAnchor, 'utf8')) as ProfileManifest
  const links = new Map<string, string>()
  /* v8 ignore next -- a real app manifest always declares its name */
  if (appManifest.name !== undefined) links.set(appManifest.name, dirname(installAnchor))
  // BFS over the resolvable dependency graph; the visited set is the link
  // map itself (first resolution wins, matching Node's own nearest-wins).
  const queue: { anchor: string; manifest: ProfileManifest }[] = [{ anchor: installAnchor, manifest: appManifest }]
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    // Peer dependencies participate: Service Definition packages (@neo/subprocess,
    // @neo/compaction, ...) are peers of their implementations, never plain
    // dependencies, yet out-of-tree plugins import them directly.
    /* v8 ignore next -- a real app manifest always declares dependencies */
    for (const dep of [...Object.keys(next.manifest.dependencies ?? {}), ...Object.keys(next.manifest.peerDependencies ?? {})]) {
      if (links.has(dep)) continue
      const dir = packageDirFromAnchor(next.anchor, dep)
      // A declared-but-uninstalled dependency cannot be a loader-visible
      // plugin; skip it rather than fail the whole boot.
      if (dir === undefined) continue
      links.set(dep, dir)
      const manifestPath = join(dir, 'package.json')
      queue.push({ anchor: manifestPath, manifest: JSON.parse(readFileSync(manifestPath, 'utf8')) as ProfileManifest })
    }
  }
  for (const [packageName, target] of links) {
    const link = join(modulesDir, packageName)
    mkdirSync(dirname(link), { recursive: true })
    ensureSymlink(link, target)
  }
}

/**
 * Read a profile's manifest.
 * @param binName - the diagnostic prefix on the thrown error.
 * @param dir - the profile directory.
 * @returns the parsed manifest.
 */
export function readProfileManifest(binName: string, dir: string): ProfileManifest {
  const path = join(dir, 'package.json')
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (error) {
    throw new Error(`${binName}: failed to read profile manifest ${path}: ${String(error)}`)
  }
  // The field checks below validate the file data before trusting the parse type.
  const parsed = JSON.parse(raw) as ProfileManifest | null
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${binName}: profile manifest ${path} must hold a JSON object`)
  }
  return parsed
}

/**
 * Write a profile's manifest back (2-space JSON, trailing newline).
 * @param dir - the profile directory.
 * @param manifest - the manifest value to persist.
 */
export function writeProfileManifest(dir: string, manifest: ProfileManifest): void {
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, undefined, 2) + '\n')
}

/** Return whether two bundle lists have the same values in the same order. */
function sameBundles(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/**
 * Normalize an exact installation-owned bundle tuple to its shipped template
 * while preserving every other manifest field. Any other list is user-owned.
 */
function normalizeShippedProfile(binName: string, name: string, dir: string, manifest: ProfileManifest): ProfileManifest {
  const installationOwned = INSTALLATION_OWNED_PROFILE_TUPLES[name]
  const current = PROFILE_TEMPLATES[name]
  if (installationOwned === undefined || current === undefined
    || !sameBundles(profileBundles(binName, dir, manifest), installationOwned)) return manifest
  const normalized = withProfileBundles(dir, manifest, current)
  writeProfileManifest(dir, normalized)
  return normalized
}

/**
 * Resolve a package's root directory from one anchor without depending on the
 * package exporting `./package.json` (`require.resolve` would need that):
 * probe the require resolution paths for a directory holding the named
 * manifest. This is Node's own node_modules lookup order, so the result
 * matches what the Loader would import from the same anchor, and
 * `existsSync` follows the symlinks pnpm's isolated layout uses.
 */
function packageDirFromAnchor(anchor: string, packageName: string): string | undefined {
  // resolve.paths returns null only for builtins, which no bundle name is.
  /* v8 ignore next */
  for (const searchPath of createRequire(anchor).resolve.paths(packageName) ?? []) {
    const candidate = join(searchPath, packageName)
    if (existsSync(join(candidate, 'package.json'))) return candidate
  }
  return undefined
}

/**
 * Resolve one bundle package's directory: installation anchor first, then the
 * profile directory. The installation-first order is the contract that
 * `@neo/base` (and every other in-box bundle) always comes from
 * the same installation as the running neo, never from a profile-local copy.
 * Resolution does not require the package to export `./package.json`.
 * @param binName - the diagnostic prefix on the thrown error.
 * @param packageName - the bundle's package name from `neo.profile.bundles`.
 * @param installAnchor - absolute path of a file inside the NEO app package (its package.json).
 * @param profileDir - the profile directory (second anchor).
 * @returns the bundle package's absolute directory.
 */
export function resolveBundleDir(
  binName: string, packageName: string, installAnchor: string, profileDir: string,
): string {
  for (const anchor of [installAnchor, join(profileDir, 'package.json')]) {
    const dir = packageDirFromAnchor(anchor, packageName)
    if (dir !== undefined) return dir
  }
  throw new Error(
    `${binName}: cannot resolve profile bundle ${JSON.stringify(packageName)} from the NEO installation or ${profileDir}; `
    + `run 'neo plugin --profile ${basename(profileDir)} install' if its dependency is not installed`,
  )
}

/**
 * Load a profile: resolve every `neo.profile.bundles` entry to its patch
 * layer and parse the profile's own patch file. A listed bundle without a
 * `neo.bundle` manifest fails loud — naming a bundle-less package as a layer
 * is a misconfiguration, not "no patches".
 * @param binName - the diagnostic prefix on thrown errors.
 * @param name - the profile name.
 * @param installAnchor - absolute path of the NEO app's package.json (first resolution anchor).
 * @param home - the Harness home; defaults to {@link resolveNeoHome}.
 * @param options - `userLayer: false` skips reading `cordis.patch.yml`, so a
 * bundles-only consumer (`--dump-default-config`, a recovery diagnostic)
 * cannot fail on a broken user layer.
 * @returns the loaded profile (empty `patches` when the user layer is skipped).
 */
export function loadProfile(
  binName: string, name: string, installAnchor: string, home: string = resolveNeoHome(),
  options: { userLayer?: boolean } = {},
): Profile {
  const dir = resolveProfileDir(name, home)
  if (!existsSync(join(dir, 'package.json'))) {
    const template = PROFILE_TEMPLATES[name]
    if (template === undefined) {
      throw new Error(
        `${binName}: profile ${JSON.stringify(name)} does not exist; create it with 'neo plugin --profile ${name} add <package>'`,
      )
    }
    initProfile(dir, template)
  }
  const manifest = normalizeShippedProfile(binName, name, dir, readProfileManifest(binName, dir))
  // A hand-written profile manifest may omit the neo section entirely.
  const layers = profileBundles(binName, dir, manifest).map((packageName): ProfileLayer => {
    const packageDir = resolveBundleDir(binName, packageName, installAnchor, dir)
    const bundleManifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as ProfileManifest
    const declared = neoManifestSection(bundleManifest)?.bundle?.patch
    if (declared === undefined) {
      throw new Error(`${binName}: profile bundle ${JSON.stringify(packageName)} declares no neo.bundle in its package.json`)
    }
    const patchPath = join(packageDir, declared)
    return { packageName, packageDir, patchPath, patches: loadOverlayPatches(binName, patchPath) }
  })
  const patchPath = join(dir, PROFILE_PATCH_FILENAME)
  const patches = options.userLayer !== false && existsSync(patchPath)
    ? loadOverlayPatches(binName, patchPath)
    : []
  return { name, dir, layers, patchPath, patches }
}

/**
 * Compose patch layers into the effective entry list over an empty root —
 * the same single `applyEntryPatches` call the boot include makes, so flag
 * derivation and config dumps see exactly what mounts.
 * @param layers - patch lists in application order.
 * @param warn - sink for skipped-patch diagnostics; defaults to silent (boot repeats them).
 * @returns the composed entry list.
 */
export function composeEntries(
  layers: readonly PatchOptions[][], warn: (message: string) => void = () => {},
): EntryOptions[] {
  return applyEntryPatches([], structuredClone(layers.flat()), (message: string, ...args: unknown[]) => {
    let index = 0
    warn(message.replace(/%C/g, () => JSON.stringify(args[index++])))
  })
}
