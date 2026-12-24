/**
 * Pure-type outlet of the session-projection Service Definition: the one projection type
 * table, importable from client aggregates without dragging the host-side
 * cordis Context merges of the package root (@neo/agent → @neo/session). Domain
 * packages may declare-merge through either the package root or this outlet —
 * re-export preserves symbol identity, so both land on the same table.
 *
 * @module @neo/session-projection/types
 */

/**
 * The single projection type table for the whole chain (host provider, wire
 * block, client cell, React hook). Domain packages merge their key here via
 * declaration merging; values are wire-JSON whole values. How a value is
 * rendered is the slot system's business, never this layer's.
 */
export interface SessionProjectionMap {}

/**
 * Companion table for a unit's INTERNAL fold state (what `apply` accumulates),
 * as opposed to the wire view in {@link SessionProjectionMap}. A domain package
 * that needs consumers to read its raw state — not just the projected view —
 * merges its key here and the registry exposes it through `stateOf`. Keys are
 * independent of `SessionProjectionMap`: a unit may publish a view, a state, or
 * both. State values are plain JSON by the unit contract.
 */
export interface SessionProjectionStateMap {}
