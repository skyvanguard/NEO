/**
 * What one deployment states about the rows of the presets it mounts.
 *
 * A preset is one file for every machine it ships to. This module turns the
 * config keys a machine states for a row into the loader patch that lays them
 * over that row's own config, one composition at a time.
 */

import type { PatchOptions } from '@neo/cordis-plugin-include'
import { isJsExpr } from '@neo/cordis-plugin-loader'
import type { RowConfig } from './preset.ts'

/** A parsed composition row, as far as this module reads one. */
interface Row {
  readonly id?: unknown
  readonly group?: unknown
  readonly config?: unknown
}

const isRow = (value: unknown): value is Row => typeof value === 'object' && value !== null

/**
 * Every row a loader patch can reach, by id: the top-level rows and the rows
 * of each group, in the order the include indexes them, so that of two rows
 * with one id the later one is the row a key lands on, here as there.
 * @param rows - a parsed entry list, unvalidated.
 * @returns the id of each reachable row with the row.
 */
function reachable(rows: unknown): [string, Row][] {
  if (!Array.isArray(rows)) return []
  return rows.filter(isRow).flatMap(row => [
    ...(typeof row.id === 'string' && row.id !== '' ? [[row.id, row] satisfies [string, Row]] : []),
    ...(row.group ? reachable(row.config) : []),
  ])
}

/**
 * A row's own config as a set of keys.
 * @param row - the row as parsed.
 * @returns the keys, none for a row that states no config, or undefined when
 * the config is anything else: a group's rows, an expression, a scalar.
 */
function ownKeys(row: Row): Record<string, unknown> | undefined {
  if (row.group) return undefined
  if (row.config === undefined || row.config === null) return {}
  if (typeof row.config !== 'object' || Array.isArray(row.config) || isJsExpr(row.config)) return undefined
  return { ...row.config }
}

/**
 * What a deployment states for one row, copied for one composition.
 *
 * A key stated without a value (left empty, or an expression that resolved to
 * nothing) is not stated: laid over the row it would take the preset's value
 * away and put none in its place.
 * @param id - the row the keys are stated for.
 * @param stated - the keys as the deployment's config holds them.
 * @returns a copy of the keys that hold a value.
 * @throws when a stated value cannot be copied, as a function cannot.
 */
function statedKeys(id: string, stated: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const valued = Object.fromEntries(Object.entries(stated).filter(([, value]) => value !== undefined && value !== null))
  try {
    return structuredClone(valued)
  } catch (error) {
    throw new Error(`rowConfig.${id} holds a value that cannot be copied, such as a function`, { cause: error })
  }
}

/**
 * The loader patches that lay a deployment's keys over the rows of one
 * composition.
 *
 * A stated key takes the place of the row's own value for it, and every key
 * the deployment does not state stays the preset's. The loader replaces a
 * row's config whole, so each patch carries the row's own keys under the
 * stated ones. The stated values are copied for each composition: the loader
 * hands a patch's config to the row as it is, and one object shared by two
 * presets would let what a plugin does to its config in one reach the other.
 * @param rows - the composition as parsed, unvalidated: what the loader will
 * not mount is left for the loader to refuse.
 * @param rowConfig - what the deployment states, by row id.
 * @returns one patch per stated row the composition has, and none for a row
 * it lacks.
 * @throws when a stated id names a row whose config is not a set of keys, or a
 * stated value cannot be copied.
 */
export function rowConfigPatches(rows: unknown, rowConfig: RowConfig): PatchOptions[] {
  const index = new Map(reachable(rows))
  return Object.entries(rowConfig).flatMap(([id, stated]) => {
    const row = index.get(id)
    if (row === undefined) return []
    const own = ownKeys(row)
    if (own === undefined) {
      throw new Error(`rowConfig.${id} names a row that cannot take config keys: its config is a list of rows or an expression`)
    }
    return [{ id, config: { ...own, ...statedKeys(id, stated) } }]
  })
}
