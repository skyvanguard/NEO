/**
 * Value bounds of the enforced JSON Schema subset: the keyword tables, the
 * well-formedness checks `assertSupportedJsonSchema` runs on a bounded node,
 * the checks `validateJsonSchemaValue` runs on a number, a string's length,
 * and an array's size, and the description of a property's bounds that the
 * generated Code Mode SDK prints.
 * @module @neo/tools/json-schema-bounds
 */

/** Bounds on a number, in the order they are checked, described, and reported. */
const NUMERIC_BOUNDS = [
  { key: 'minimum', lower: true, exclusive: false, expectation: 'at least' },
  { key: 'exclusiveMinimum', lower: true, exclusive: true, expectation: 'greater than' },
  { key: 'maximum', lower: false, exclusive: false, expectation: 'at most' },
  { key: 'exclusiveMaximum', lower: false, exclusive: true, expectation: 'less than' },
] as const

/** The keywords that bound a string's length, and the unit a violation counts in. */
export const LENGTH_BOUNDS = { minKey: 'minLength', maxKey: 'maxLength', unit: 'character' } as const

/** The keywords that bound an array's size, and the unit a violation counts in. */
export const ITEM_BOUNDS = { minKey: 'minItems', maxKey: 'maxItems', unit: 'item' } as const

/** Every bound keyword: the four on a number, then a string's length and an array's size. */
export const BOUND_KEYWORDS = [
  ...NUMERIC_BOUNDS.map(bound => bound.key),
  LENGTH_BOUNDS.minKey,
  LENGTH_BOUNDS.maxKey,
  ITEM_BOUNDS.minKey,
  ITEM_BOUNDS.maxKey,
] as const

/** One keyword that bounds a number, a string's length, or an array's size. */
export type BoundKeyword = typeof BOUND_KEYWORDS[number]

/** Which side of a number a bound limits, and whether a value equal to it is outside. */
interface NumericBoundKind {
  readonly lower: boolean
  readonly exclusive: boolean
}

/** The pair of keywords that bounds one kind of count. */
type CountBounds = typeof LENGTH_BOUNDS | typeof ITEM_BOUNDS

/** The fields this module reads from an asserted schema node. */
type BoundedNode = { readonly [K in BoundKeyword]?: number } & { readonly items?: BoundedNode }

/** The own fields of a schema node that has not been asserted yet. */
type UnassertedNode = Readonly<Record<string, unknown>>

/**
 * Test for the one numeric value the subset admits, as a schema's bound or as
 * a candidate value: a finite number that is not negative zero, which JSON
 * text does not round-trip.
 * @param value - any value.
 * @returns whether the value is a lossless finite JSON number.
 */
export function isJsonNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)
}

/** Read one own bound, as every supported keyword is read from an asserted node. */
function ownBound(node: BoundedNode, key: BoundKeyword): number | undefined {
  return Object.hasOwn(node, key) ? node[key] : undefined
}

/**
 * Whether a number lies outside one bound. Both are the doubles JSON parsing
 * produced, so the comparison is exact for the values the harness holds.
 */
function outsideNumericBound(value: number, bound: number, kind: NumericBoundKind): boolean {
  if (kind.lower) return kind.exclusive ? value <= bound : value < bound
  return kind.exclusive ? value >= bound : value > bound
}

/**
 * Check the bounds declared on one `number` or `integer` node. Each must be a
 * finite JSON number, and no lower bound may exclude every value an upper
 * bound admits: such a pair rejects like a `const` outside its `enum`. Only
 * bounds are compared with each other, so a range that holds no integer, or
 * no `enum` entry, is accepted and fails every value.
 * @param node - the node's own fields.
 * @param path - the node's schema path.
 * @returns one violation per malformed bound and per pair that admits no value.
 */
export function numericBoundSchemaViolations(node: UnassertedNode, path: string): string[] {
  const violations: string[] = []
  const declared: (typeof NUMERIC_BOUNDS[number] & { readonly bound: number })[] = []
  for (const kind of NUMERIC_BOUNDS) {
    if (!Object.hasOwn(node, kind.key)) continue
    const bound = node[kind.key]
    if (isJsonNumber(bound)) {
      declared.push({ ...kind, bound })
    } else {
      violations.push(kind.exclusive && typeof bound === 'boolean'
        ? `${path}.${kind.key} must be a finite JSON number (the draft-04 boolean form is not supported)`
        : `${path}.${kind.key} must be a finite JSON number`)
    }
  }
  for (const low of declared) {
    if (!low.lower) continue
    for (const high of declared) {
      if (!high.lower && outsideNumericBound(high.bound, low.bound, { lower: true, exclusive: low.exclusive || high.exclusive })) {
        violations.push(`${path}.${low.key} and ${path}.${high.key} admit no value`)
      }
    }
  }
  return violations
}

/** Read one own count bound, recording a violation unless it is a non-negative integer. */
function readCountBound(node: UnassertedNode, key: BoundKeyword, path: string, violations: string[]): number | undefined {
  if (!Object.hasOwn(node, key)) return undefined
  const bound = node[key]
  if (isJsonNumber(bound) && Number.isInteger(bound) && bound >= 0) return bound
  violations.push(`${path}.${key} must be a non-negative integer`)
  return undefined
}

/**
 * Check the count bounds declared on one `string` or `array` node: each must
 * be a non-negative integer, and a minimum above the maximum rejects.
 * @param node - the node's own fields.
 * @param path - the node's schema path.
 * @param bounds - the node type's pair of count keywords.
 * @returns one violation per malformed bound, or one for a pair that admits no value.
 */
export function countBoundSchemaViolations(node: UnassertedNode, path: string, bounds: CountBounds): string[] {
  const violations: string[] = []
  const minimum = readCountBound(node, bounds.minKey, path, violations)
  const maximum = readCountBound(node, bounds.maxKey, path, violations)
  if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
    violations.push(`${path}.${bounds.minKey} and ${path}.${bounds.maxKey} admit no value`)
  }
  return violations
}

/**
 * Check one number against the numeric bounds its node declares.
 * @param node - the asserted `number` or `integer` node.
 * @param value - the candidate, already known to be a finite JSON number.
 * @param label - the value's diagnostic path.
 * @returns one violation per bound the value lies outside.
 */
export function numericBoundViolations(node: BoundedNode, value: number, label: string): string[] {
  const violations: string[] = []
  for (const kind of NUMERIC_BOUNDS) {
    const bound = ownBound(node, kind.key)
    if (bound !== undefined && outsideNumericBound(value, bound, kind)) {
      violations.push(`"${label}" must be ${kind.expectation} ${bound}`)
    }
  }
  return violations
}

/**
 * Count a string's Unicode code points, the unit JSON Schema defines for
 * `minLength` and `maxLength`: a surrogate pair is one, a lone surrogate is one.
 * @param value - the string to measure.
 * @returns the number of code points.
 */
export function codePointLength(value: string): number {
  let count = 0
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) index++
    }
    count++
  }
  return count
}

/**
 * Check a count against the pair of bounds its node declares. A violation
 * states the two counts and never quotes the value, which may be large or
 * private.
 */
function countBoundViolations(node: BoundedNode, count: number, label: string, bounds: CountBounds): string[] {
  const violations: string[] = []
  const quantity = (limit: number): string => `${limit} ${bounds.unit}${limit === 1 ? '' : 's'}`
  const minimum = ownBound(node, bounds.minKey)
  if (minimum !== undefined && count < minimum) {
    violations.push(`"${label}" must have at least ${quantity(minimum)} (got ${count})`)
  }
  const maximum = ownBound(node, bounds.maxKey)
  if (maximum !== undefined && count > maximum) {
    violations.push(`"${label}" must have at most ${quantity(maximum)} (got ${count})`)
  }
  return violations
}

/**
 * Check one string against the length bounds its node declares. The code
 * points are counted only when the node declares one.
 * @param node - the asserted `string` node.
 * @param value - the candidate string.
 * @param label - the value's diagnostic path.
 * @returns one violation per bound the length lies outside.
 */
export function lengthBoundViolations(node: BoundedNode, value: string, label: string): string[] {
  if (!Object.hasOwn(node, LENGTH_BOUNDS.minKey) && !Object.hasOwn(node, LENGTH_BOUNDS.maxKey)) return []
  return countBoundViolations(node, codePointLength(value), label, LENGTH_BOUNDS)
}

/**
 * Check one array's size against the item bounds its node declares.
 * @param node - the asserted `array` node.
 * @param size - the candidate array's length.
 * @param label - the value's diagnostic path.
 * @returns one violation per bound the size lies outside.
 */
export function itemBoundViolations(node: BoundedNode, size: number, label: string): string[] {
  return countBoundViolations(node, size, label, ITEM_BOUNDS)
}

/**
 * Whether a bound is the edge of the safe-integer range. A schema generator
 * writes that pair on every integer field to say "any integer", so stating it
 * above each one would tell the model nothing about the tool.
 */
function isSafeIntegerEdge(key: BoundKeyword, bound: number): boolean {
  return (key === 'minimum' && bound === Number.MIN_SAFE_INTEGER) || (key === 'maximum' && bound === Number.MAX_SAFE_INTEGER)
}

/**
 * Describe the bounds on a property's value for the comment the generated SDK
 * puts above that property: the node's own, then those of its items in
 * parentheses after `items:`, through any depth of nested arrays. Keywords
 * keep their JSON Schema names, so the text matches the native schema. The
 * safe-integer range is enforced like any bound and left out of the text. A
 * bound on a union branch is not described: the walk follows `items` only,
 * which keeps it a loop and its text linear in the nesting depth.
 * @param schema - one node of an asserted schema.
 * @returns the description, or `undefined` when neither the node nor its items declare a bound it states.
 */
export function describeJsonSchemaBounds(schema: BoundedNode): string | undefined {
  const levels: string[] = []
  let deepest = -1
  for (let node: BoundedNode | undefined = schema; node !== undefined; node = Object.hasOwn(node, 'items') ? node.items : undefined) {
    const own: string[] = []
    for (const key of BOUND_KEYWORDS) {
      const bound = ownBound(node, key)
      if (bound !== undefined && !isSafeIntegerEdge(key, bound)) own.push(`${key} ${bound}`)
    }
    if (own.length > 0) deepest = levels.length
    levels.push(own.join(', '))
  }
  if (deepest < 0) return undefined
  const parts: string[] = []
  let outer = ''
  for (const [depth, own] of levels.slice(0, deepest + 1).entries()) {
    if (depth > 0) parts.push(outer === '' ? 'items: (' : ', items: (')
    parts.push(own)
    outer = own
  }
  parts.push(')'.repeat(deepest))
  return parts.join('')
}
