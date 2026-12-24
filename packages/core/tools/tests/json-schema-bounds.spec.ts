import { describe, expect, it } from 'vitest'
import {
  assertSupportedJsonSchema,
  JsonSchemaError,
  validateJsonSchemaValue,
  type JsonSchemaNode,
  type JsonSchemaType,
} from '../src/index.ts'
import { codePointLength, describeJsonSchemaBounds } from '../src/json-schema-bounds.ts'

/**
 * Value bounds of the enforced subset: where each keyword may sit, what a
 * well-formed bound is, and what a value just inside, on, and just outside
 * each bound does. Every assertion on a schema or a value goes through the
 * same two entry points the registry, the MCP bridge, subagents, and workflows
 * use; the code-point count and the description the generated SDK prints are
 * tested directly.
 */

const NUMERIC = ['minimum', 'exclusiveMinimum', 'maximum', 'exclusiveMaximum'] as const
const LENGTH = ['minLength', 'maxLength'] as const
const ITEMS = ['minItems', 'maxItems'] as const
const BOUNDS = [...NUMERIC, ...LENGTH, ...ITEMS] as const
const TYPES: readonly JsonSchemaType[] = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']
const HOME: Record<typeof BOUNDS[number], readonly JsonSchemaType[]> = {
  minimum: ['number', 'integer'],
  exclusiveMinimum: ['number', 'integer'],
  maximum: ['number', 'integer'],
  exclusiveMaximum: ['number', 'integer'],
  minLength: ['string'],
  maxLength: ['string'],
  minItems: ['array'],
  maxItems: ['array'],
}
/** An astral character: one code point, two UTF-16 code units. */
const ASTRAL = '\u{1F600}'

function asserted(schema: unknown): JsonSchemaNode {
  assertSupportedJsonSchema(schema)
  return schema
}

function violationsOf(schema: unknown): string[] {
  try {
    assertSupportedJsonSchema(schema)
  } catch (error: unknown) {
    if (error instanceof JsonSchemaError) return error.violations
    throw error
  }
  return []
}

function check(schema: unknown, value: unknown): string[] {
  return validateJsonSchemaValue(asserted(schema), value)
}

describe('bound keywords at registration', () => {
  it('accepts each bound only on the type it constrains', () => {
    for (const keyword of BOUNDS) {
      for (const type of TYPES) {
        const expected = HOME[keyword].includes(type) ? [] : [`schema.${keyword} is not supported on type "${type}"`]
        expect(violationsOf({ type, [keyword]: 1 }), `${keyword} on ${type}`).toEqual(expected)
      }
    }
  })

  it('accepts bounds at every depth the subset reaches', () => {
    expect(violationsOf({
      type: 'object',
      properties: {
        count: { type: 'integer', minimum: 1, maximum: 100 },
        ratio: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
        name: { type: 'string', minLength: 1, maxLength: 64 },
        tags: { type: 'array', minItems: 0, maxItems: 5, items: { type: 'string', maxLength: 16 } },
        either: { oneOf: [{ type: 'string', maxLength: 3 }, { type: 'integer', minimum: 0 }] },
      },
      required: ['count'],
    })).toEqual([])
  })

  it('accepts the widest and the tightest well-formed bounds', () => {
    for (const schema of [
      { type: 'number', minimum: -1e308, maximum: 1e308 },
      { type: 'number', minimum: 5, maximum: 5 },
      { type: 'number', minimum: -2.5, exclusiveMaximum: -2.4 },
      { type: 'integer', minimum: 0.5, maximum: 2 ** 53 },
      { type: 'string', minLength: 0, maxLength: 0 },
      { type: 'string', minLength: 2, maxLength: 2 },
      { type: 'array', minItems: 0, maxItems: 0 },
      { type: 'array', minItems: 2 ** 31 },
    ]) {
      expect(violationsOf(schema), JSON.stringify(schema)).toEqual([])
    }
  })

  it('rejects a bound on a node that declares no type, and beside oneOf', () => {
    expect(violationsOf(Object.fromEntries(BOUNDS.map(keyword => [keyword, 1]))))
      .toEqual(BOUNDS.map(keyword => `schema.${keyword} requires type or oneOf`))
    for (const keyword of BOUNDS) {
      expect(violationsOf({ oneOf: [{ type: 'string' }, { type: 'integer' }], [keyword]: 1 }), keyword)
        .toEqual([`schema.${keyword} is not supported beside oneOf`])
    }
  })

  it('rejects a numeric bound that is not a finite JSON number', () => {
    for (const keyword of NUMERIC) {
      const malformed = ['1', null, [1], {}, Number.NaN, Number.POSITIVE_INFINITY, -0, 1n]
      for (const [index, bound] of malformed.entries()) {
        expect(violationsOf({ type: 'number', [keyword]: bound }), `${keyword} #${index}`)
          .toEqual([`schema.${keyword} must be a finite JSON number`])
      }
    }
    expect(violationsOf({ type: 'object', properties: { n: { type: 'integer', maximum: 'ten' } } }))
      .toEqual(['schema.properties.n.maximum must be a finite JSON number'])
  })

  it('rejects the draft-04 boolean form of the exclusive bounds', () => {
    expect(violationsOf({ type: 'number', minimum: 0, exclusiveMinimum: true, maximum: 9, exclusiveMaximum: false })).toEqual([
      'schema.exclusiveMinimum must be a finite JSON number (the draft-04 boolean form is not supported)',
      'schema.exclusiveMaximum must be a finite JSON number (the draft-04 boolean form is not supported)',
    ])
    // The hint is for the keywords that had a boolean form; an inclusive bound never did.
    expect(violationsOf({ type: 'number', minimum: true, maximum: false })).toEqual([
      'schema.minimum must be a finite JSON number',
      'schema.maximum must be a finite JSON number',
    ])
  })

  it('rejects a length or item bound that is not a non-negative integer', () => {
    for (const [type, keywords] of [['string', LENGTH], ['array', ITEMS]] as const) {
      for (const keyword of keywords) {
        const malformed = [-1, 1.5, '3', null, true, [2], Number.NaN, Number.POSITIVE_INFINITY, -0, 2n]
        for (const [index, bound] of malformed.entries()) {
          expect(violationsOf({ type, [keyword]: bound }), `${keyword} #${index}`)
            .toEqual([`schema.${keyword} must be a non-negative integer`])
        }
      }
    }
  })

  it('rejects bounds that admit no value, as it rejects a const outside its enum', () => {
    expect(violationsOf({ type: 'number', minimum: 5, maximum: 4 }))
      .toEqual(['schema.minimum and schema.maximum admit no value'])
    expect(violationsOf({ type: 'number', minimum: 5, exclusiveMaximum: 5 }))
      .toEqual(['schema.minimum and schema.exclusiveMaximum admit no value'])
    expect(violationsOf({ type: 'integer', exclusiveMinimum: 5, maximum: 5 }))
      .toEqual(['schema.exclusiveMinimum and schema.maximum admit no value'])
    expect(violationsOf({ type: 'integer', exclusiveMinimum: 5, exclusiveMaximum: 5 }))
      .toEqual(['schema.exclusiveMinimum and schema.exclusiveMaximum admit no value'])
    expect(violationsOf({ type: 'number', minimum: 10, exclusiveMinimum: 10, maximum: 1, exclusiveMaximum: 1 })).toEqual([
      'schema.minimum and schema.maximum admit no value',
      'schema.minimum and schema.exclusiveMaximum admit no value',
      'schema.exclusiveMinimum and schema.maximum admit no value',
      'schema.exclusiveMinimum and schema.exclusiveMaximum admit no value',
    ])
    expect(violationsOf({ type: 'string', minLength: 3, maxLength: 2 }))
      .toEqual(['schema.minLength and schema.maxLength admit no value'])
    expect(violationsOf({ type: 'object', properties: { list: { type: 'array', minItems: 2, maxItems: 1 } } }))
      .toEqual(['schema.properties.list.minItems and schema.properties.list.maxItems admit no value'])
  })

  it('rejects a bound declared as undefined rather than reading it as absent', () => {
    expect(violationsOf({ type: 'number', minimum: undefined })).toEqual(['schema.minimum must be a finite JSON number'])
    expect(violationsOf({ type: 'string', maxLength: undefined })).toEqual(['schema.maxLength must be a non-negative integer'])
    expect(violationsOf({ type: 'array', minItems: undefined })).toEqual(['schema.minItems must be a non-negative integer'])
  })

  it('compares only well-formed bounds, so one mistake is reported once', () => {
    expect(violationsOf({ type: 'number', minimum: 'x', maximum: 1 })).toEqual(['schema.minimum must be a finite JSON number'])
    expect(violationsOf({ type: 'string', minLength: 5, maxLength: -1 })).toEqual(['schema.maxLength must be a non-negative integer'])
    expect(violationsOf({ type: 'array', minItems: 1.5, maxItems: 1 })).toEqual(['schema.minItems must be a non-negative integer'])
  })

  it('accepts a range that only the value type or an enum empties, and fails every value against it', () => {
    // Only bounds are compared with each other at registration.
    const noInteger = { type: 'integer', exclusiveMinimum: 1, exclusiveMaximum: 2 }
    expect(check(noInteger, 1)).toEqual(['"value" must be greater than 1'])
    expect(check(noInteger, 2)).toEqual(['"value" must be less than 2'])
    expect(check({ type: 'integer', minimum: 1.2, maximum: 1.8 }, 1)).toEqual(['"value" must be at least 1.2'])
    expect(check({ type: 'integer', enum: [1, 2], minimum: 5 }, 2)).toEqual(['"value" must be at least 5'])
  })

  it('keeps rejecting the neighbouring keywords it does not enforce', () => {
    const bounded: Record<string, Record<string, unknown>> = {
      format: { type: 'string', maxLength: 5 },
      pattern: { type: 'string', minLength: 1 },
      multipleOf: { type: 'integer', minimum: 0 },
      uniqueItems: { type: 'array', maxItems: 3 },
      minProperties: { type: 'object' },
      maxProperties: { type: 'object' },
      anyOf: { type: 'integer', maximum: 5 },
      allOf: { type: 'integer', maximum: 5 },
      not: { type: 'integer', maximum: 5 },
      $ref: { type: 'integer', maximum: 5 },
      $defs: { type: 'integer', maximum: 5 },
      minContains: { type: 'array', minItems: 1 },
      maxContains: { type: 'array', minItems: 1 },
    }
    for (const [keyword, node] of Object.entries(bounded)) {
      const violations = violationsOf({ ...node, [keyword]: 1 })
      expect(violations, keyword).toHaveLength(1)
      expect(violations[0], keyword).toContain(`schema.${keyword} is not a supported keyword (subset: `)
    }
  })
})

describe('numeric bounds on a value', () => {
  it('admits a value on an inclusive bound and rejects the first value outside it', () => {
    const schema = { type: 'number', minimum: 1, maximum: 10 }
    for (const value of [1, 1 + Number.EPSILON, 5.5, 10 - 2 ** -49, 10]) expect(check(schema, value), String(value)).toEqual([])
    expect(check(schema, 1 - 2 ** -53)).toEqual(['"value" must be at least 1'])
    expect(check(schema, 0)).toEqual(['"value" must be at least 1'])
    expect(check(schema, 10 + 2 ** -49)).toEqual(['"value" must be at most 10'])
    expect(check(schema, 1e9)).toEqual(['"value" must be at most 10'])
  })

  it('rejects a value on an exclusive bound and admits the first value inside it', () => {
    const schema = { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 }
    for (const value of [Number.MIN_VALUE, 0.5, 1 - 2 ** -53]) expect(check(schema, value), String(value)).toEqual([])
    expect(check(schema, 0)).toEqual(['"value" must be greater than 0'])
    expect(check(schema, -Number.MIN_VALUE)).toEqual(['"value" must be greater than 0'])
    expect(check(schema, 1)).toEqual(['"value" must be less than 1'])
    expect(check(schema, 1 + Number.EPSILON)).toEqual(['"value" must be less than 1'])
  })

  it('applies the same bounds to an integer, after the integer check', () => {
    const schema = { type: 'integer', minimum: 1, exclusiveMaximum: 4 }
    for (const value of [1, 2, 3]) expect(check(schema, value), String(value)).toEqual([])
    expect(check(schema, 0)).toEqual(['"value" must be at least 1'])
    expect(check(schema, 4)).toEqual(['"value" must be less than 4'])
    // A wrong type is reported alone: a bound says nothing about a non-integer.
    expect(check(schema, 2.5)).toEqual(['"value" must be an integer'])
    expect(check(schema, 99.5)).toEqual(['"value" must be an integer'])
    expect(check(schema, '2')).toEqual(['"value" must be an integer'])
    // A fractional bound on an integer is legal JSON Schema: 0 is outside it, 1 inside.
    expect(check({ type: 'integer', minimum: 0.5 }, 0)).toEqual(['"value" must be at least 0.5'])
    expect(check({ type: 'integer', minimum: 0.5 }, 1)).toEqual([])
  })

  it('bounds negative numbers and zero like any other', () => {
    const schema = { type: 'number', minimum: -5, exclusiveMaximum: 0 }
    for (const value of [-5, -0.001]) expect(check(schema, value), String(value)).toEqual([])
    expect(check(schema, -5.001)).toEqual(['"value" must be at least -5'])
    expect(check(schema, 0)).toEqual(['"value" must be less than 0'])
    expect(check({ type: 'number', maximum: 0 }, 0)).toEqual([])
    expect(check({ type: 'number', minimum: 0 }, 0)).toEqual([])
  })

  it('reports every bound a value lies outside, in keyword order', () => {
    const lower = { type: 'number', minimum: 5, exclusiveMinimum: 2 }
    expect(check(lower, 6)).toEqual([])
    expect(check(lower, 3)).toEqual(['"value" must be at least 5'])
    expect(check(lower, 2)).toEqual(['"value" must be at least 5', '"value" must be greater than 2'])
    const upper = { type: 'integer', maximum: 5, exclusiveMaximum: 9 }
    expect(check(upper, 9)).toEqual(['"value" must be at most 5', '"value" must be less than 9'])
  })

  it('compares the doubles the validator receives, exactly, beyond the safe-integer range', () => {
    // A JSON integer above 2^53 reaches the validator as the nearest double;
    // the bound was parsed the same way, so the comparison is between two doubles.
    const limit = 2 ** 53
    expect(check({ type: 'integer', maximum: limit }, limit)).toEqual([])
    expect(check({ type: 'integer', maximum: limit }, limit + 2)).toEqual([`"value" must be at most ${limit}`])
    expect(check({ type: 'integer', exclusiveMaximum: limit }, limit)).toEqual([`"value" must be less than ${limit}`])
    expect(check({ type: 'integer', minimum: Number.MAX_SAFE_INTEGER }, 2 ** 60)).toEqual([])
    expect(check({ type: 'number', minimum: 1e300 }, 1e299)).toEqual(['"value" must be at least 1e+300'])
    expect(check({ type: 'number', maximum: Number.MAX_VALUE }, Number.MAX_VALUE)).toEqual([])
  })

  it('never compares a value that is not a finite JSON number', () => {
    const schema = { type: 'number', minimum: 1, maximum: 10 }
    expect(check(schema, 5n)).toEqual(['"value" must be a number'])
    expect(check(schema, '5')).toEqual(['"value" must be a number'])
    expect(check(schema, Number.NaN)).toEqual(['"value" must be a finite JSON number'])
    expect(check(schema, Number.POSITIVE_INFINITY)).toEqual(['"value" must be a finite JSON number'])
    expect(check({ type: 'number', minimum: -1 }, -0)).toEqual(['"value" must be a finite JSON number'])
    expect(check({ type: 'integer', minimum: 1 }, 5n)).toEqual(['"value" must be an integer'])
  })

  it('checks enum and const before the bounds, and the bounds on a listed value', () => {
    const listed = { type: 'integer', enum: [1, 2, 3], minimum: 2 }
    expect(check(listed, 7)).toEqual(['"value" must be one of [1,2,3]'])
    expect(check(listed, 1)).toEqual(['"value" must be at least 2'])
    expect(check(listed, 2)).toEqual([])
    const fixed = { type: 'number', const: 4, maximum: 9 }
    expect(check(fixed, 12)).toEqual(['"value" must be 4'])
    expect(check(fixed, 4)).toEqual([])
  })
})

describe('length bounds on a string', () => {
  it('admits a string on either bound and rejects the first length outside it', () => {
    const schema = { type: 'string', minLength: 2, maxLength: 4 }
    for (const value of ['ab', 'abc', 'abcd']) expect(check(schema, value), value).toEqual([])
    expect(check(schema, 'a')).toEqual(['"value" must have at least 2 characters (got 1)'])
    expect(check(schema, '')).toEqual(['"value" must have at least 2 characters (got 0)'])
    expect(check(schema, 'abcde')).toEqual(['"value" must have at most 4 characters (got 5)'])
  })

  it('treats the empty string as length zero', () => {
    expect(check({ type: 'string', minLength: 0 }, '')).toEqual([])
    expect(check({ type: 'string', minLength: 1 }, '')).toEqual(['"value" must have at least 1 character (got 0)'])
    expect(check({ type: 'string', maxLength: 0 }, '')).toEqual([])
    expect(check({ type: 'string', maxLength: 0 }, 'a')).toEqual(['"value" must have at most 0 characters (got 1)'])
    expect(check({ type: 'string', maxLength: 1 }, 'ab')).toEqual(['"value" must have at most 1 character (got 2)'])
  })

  it('counts Unicode code points, not UTF-16 code units', () => {
    const three = ASTRAL.repeat(3)
    expect(three).toHaveLength(6)
    expect(check({ type: 'string', maxLength: 3 }, three)).toEqual([])
    expect(check({ type: 'string', minLength: 3 }, three)).toEqual([])
    expect(check({ type: 'string', maxLength: 2 }, three)).toEqual(['"value" must have at most 2 characters (got 3)'])
    expect(check({ type: 'string', minLength: 2 }, ASTRAL)).toEqual(['"value" must have at least 2 characters (got 1)'])
    // A combining sequence is two code points: JSON Schema does not count graphemes.
    expect(check({ type: 'string', maxLength: 1 }, 'e\u0301')).toEqual(['"value" must have at most 1 character (got 2)'])
  })

  it('counts a lone surrogate as one code point', () => {
    expect(codePointLength('')).toBe(0)
    expect(codePointLength('abc')).toBe(3)
    expect(codePointLength(`a${ASTRAL}b`)).toBe(3)
    expect(codePointLength('\ud83d')).toBe(1)
    expect(codePointLength('\ude00')).toBe(1)
    expect(codePointLength('\ud83dx')).toBe(2)
    expect(codePointLength('\ude00\ud83d')).toBe(2)
    expect(codePointLength(`\ud83d${ASTRAL}`)).toBe(2)
    for (const sample of ['plain', ASTRAL.repeat(4), `x${ASTRAL}\ud83dy\ude00`, 'e\u0301']) {
      // The string iterator yields code points: an independent count to compare with.
      expect(codePointLength(sample), JSON.stringify(sample)).toBe(Array.from(sample).length)
    }
  })

  it('reports lengths and never the string', () => {
    const secret = 's3cret-token-'.repeat(50)
    const violations = check({ type: 'object', properties: { key: { type: 'string', maxLength: 8 } } }, { key: secret })
    expect(violations).toEqual([`"value.key" must have at most 8 characters (got ${secret.length})`])
    expect(violations.join('\n')).not.toContain('s3cret')
  })

  it('reports a wrong type alone, and checks enum and const first', () => {
    expect(check({ type: 'string', minLength: 3 }, 12345)).toEqual(['"value" must be a string'])
    expect(check({ type: 'string', enum: ['a', 'abc'], minLength: 2 }, 'zzzz')).toEqual(['"value" must be one of ["a","abc"]'])
    expect(check({ type: 'string', enum: ['a', 'abc'], minLength: 2 }, 'a')).toEqual(['"value" must have at least 2 characters (got 1)'])
    expect(check({ type: 'string', const: 'abc', maxLength: 5 }, 'abc')).toEqual([])
  })
})

describe('item bounds on an array', () => {
  it('admits an array on either bound and rejects the first size outside it', () => {
    const schema = { type: 'array', minItems: 1, maxItems: 2, items: { type: 'integer' } }
    for (const value of [[1], [1, 2]]) expect(check(schema, value), JSON.stringify(value)).toEqual([])
    expect(check(schema, [])).toEqual(['"value" must have at least 1 item (got 0)'])
    expect(check(schema, [1, 2, 3])).toEqual(['"value" must have at most 2 items (got 3)'])
  })

  it('treats the empty array as size zero, with or without an items schema', () => {
    expect(check({ type: 'array', minItems: 0 }, [])).toEqual([])
    expect(check({ type: 'array', maxItems: 0 }, [])).toEqual([])
    expect(check({ type: 'array', maxItems: 0 }, [null])).toEqual(['"value" must have at most 0 items (got 1)'])
    expect(check({ type: 'array', minItems: 2 }, ['only'])).toEqual(['"value" must have at least 2 items (got 1)'])
    expect(check({ type: 'array', maxItems: 1 }, [1, 'mixed'])).toEqual(['"value" must have at most 1 item (got 2)'])
  })

  it('reports the array before its items, and each bounded item under its own path', () => {
    const schema = { type: 'array', maxItems: 2, items: { type: 'integer', minimum: 0 } }
    expect(check(schema, [1, -2, -3])).toEqual([
      '"value" must have at most 2 items (got 3)',
      '"value[1]" must be at least 0',
      '"value[2]" must be at least 0',
    ])
    expect(check(schema, 'not an array')).toEqual(['"value" must be an array'])
  })

  it('bounds nested arrays, strings, and numbers under their own paths', () => {
    const schema = {
      type: 'object',
      properties: {
        name: { type: 'string', maxLength: 2 },
        rows: { type: 'array', minItems: 1, items: { type: 'array', maxItems: 1, items: { type: 'string', minLength: 1 } } },
        page: { type: 'integer', minimum: 1 },
      },
    }
    expect(check(schema, { name: 'ab', rows: [['x']], page: 1 })).toEqual([])
    expect(check(schema, { name: 'abc', rows: [['x', ''], []], page: 0 })).toEqual([
      '"value.name" must have at most 2 characters (got 3)',
      '"value.rows[0]" must have at most 1 item (got 2)',
      '"value.rows[0][1]" must have at least 1 character (got 0)',
      '"value.page" must be at least 1',
    ])
    expect(check(schema, { rows: [] })).toEqual(['"value.rows" must have at least 1 item (got 0)'])
  })

  it('lets a bound decide which oneOf branch a value matches', () => {
    const apart = { oneOf: [{ type: 'integer', maximum: 9 }, { type: 'integer', minimum: 100 }] }
    expect(check(apart, 5)).toEqual([])
    expect(check(apart, 100)).toEqual([])
    expect(check(apart, 50)).toEqual(['"value" must match exactly one oneOf branch (matched 0)'])
    const touching = { oneOf: [{ type: 'integer', maximum: 10 }, { type: 'integer', minimum: 10 }] }
    expect(check(touching, 10)).toEqual(['"value" must match exactly one oneOf branch (matched 2)'])
    const sized = { oneOf: [{ type: 'array', maxItems: 1 }, { type: 'string', minLength: 2 }] }
    expect(check(sized, ['one'])).toEqual([])
    expect(check(sized, 'ab')).toEqual([])
    expect(check(sized, 'a')).toEqual(['"value" must match exactly one oneOf branch (matched 0)'])
  })

  it('enforces own bounds only', () => {
    // An asserted schema is a plain record, so this shape cannot be registered;
    // the validator reads each keyword as an own property all the same.
    const inherited = { minimum: 5, minLength: 5, minItems: 5 }
    for (const [type, value] of [['integer', 1], ['string', 'a'], ['array', []]] as const) {
      const node = Object.assign(Object.create(inherited) as JsonSchemaNode, { type })
      expect(node.minimum, type).toBe(5)
      expect(validateJsonSchemaValue(node, value), type).toEqual([])
    }
  })

  it('uses the arguments label for a bounded root reached through an empty path', () => {
    expect(validateJsonSchemaValue(asserted({ type: 'array', maxItems: 1 }), [1, 2], ''))
      .toEqual(['"arguments" must have at most 1 item (got 2)'])
    expect(validateJsonSchemaValue(asserted({ type: 'string', minLength: 1 }), '', ''))
      .toEqual(['"arguments" must have at least 1 character (got 0)'])
    expect(validateJsonSchemaValue(asserted({ type: 'integer', exclusiveMinimum: 0 }), 0, ''))
      .toEqual(['"arguments" must be greater than 0'])
  })
})

describe('describeJsonSchemaBounds', () => {
  it('describes nothing for a node without bounds', () => {
    for (const schema of [
      {},
      { type: 'string', enum: ['a'], description: 'minimum 3' },
      { type: 'integer', const: 5, default: 5 },
      { type: 'array', items: { type: 'array', items: { type: 'string' } } },
      { type: 'object', properties: { inner: { type: 'integer', minimum: 1 } } },
      { oneOf: [{ type: 'integer', minimum: 1 }, { type: 'null' }] },
    ]) {
      expect(describeJsonSchemaBounds(asserted(schema)), JSON.stringify(schema)).toBeUndefined()
    }
  })

  it('lists a node\'s bounds under their JSON Schema names, in a fixed order', () => {
    expect(describeJsonSchemaBounds(asserted({ type: 'integer', maximum: 100, minimum: 1 }))).toBe('minimum 1, maximum 100')
    const everyNumericBound = { type: 'number', exclusiveMaximum: 1, maximum: 2, exclusiveMinimum: -0.5, minimum: -1e21 }
    expect(describeJsonSchemaBounds(asserted(everyNumericBound)))
      .toBe('minimum -1e+21, exclusiveMinimum -0.5, maximum 2, exclusiveMaximum 1')
    expect(describeJsonSchemaBounds(asserted({ type: 'string', maxLength: 64, minLength: 0 }))).toBe('minLength 0, maxLength 64')
    expect(describeJsonSchemaBounds(asserted({ type: 'array', maxItems: 50 }))).toBe('maxItems 50')
  })

  it('follows items through nested arrays, each level in its own parentheses', () => {
    expect(describeJsonSchemaBounds(asserted({ type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', maxLength: 512 } })))
      .toBe('minItems 1, maxItems 50, items: (maxLength 512)')
    expect(describeJsonSchemaBounds(asserted({ type: 'array', items: { type: 'integer', minimum: 0, maximum: 9 } })))
      .toBe('items: (minimum 0, maximum 9)')
    expect(describeJsonSchemaBounds(asserted({ type: 'array', items: { type: 'array', items: { type: 'integer', minimum: 0 } } })))
      .toBe('items: (items: (minimum 0))')
    // Two array levels can carry the same keyword: the parentheses say which level each belongs to.
    expect(describeJsonSchemaBounds(asserted({ type: 'array', items: { type: 'array', maxItems: 1, items: { type: 'string', maxLength: 4 } } })))
      .toBe('items: (maxItems 1, items: (maxLength 4))')
    expect(describeJsonSchemaBounds(asserted({
      type: 'array',
      maxItems: 2,
      items: { type: 'array', items: { type: 'array', minItems: 3, items: { type: 'number', exclusiveMaximum: 1 } } },
    }))).toBe('maxItems 2, items: (items: (minItems 3, items: (exclusiveMaximum 1)))')
    // Levels below the deepest bounded one add nothing.
    expect(describeJsonSchemaBounds(asserted({ type: 'array', maxItems: 2, items: { type: 'array', items: { type: 'string' } } })))
      .toBe('maxItems 2')
  })

  it('leaves out the safe-integer range a generator writes on every integer, and still enforces it', () => {
    const anyInteger = { type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER }
    expect(describeJsonSchemaBounds(asserted(anyInteger))).toBeUndefined()
    expect(describeJsonSchemaBounds(asserted({ type: 'array', maxItems: 3, items: anyInteger }))).toBe('maxItems 3')
    // Only that pair of values, each on its own keyword: any other bound is stated.
    expect(describeJsonSchemaBounds(asserted({ type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }))).toBe('minimum 1')
    expect(describeJsonSchemaBounds(asserted({ type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: 10 }))).toBe('maximum 10')
    expect(describeJsonSchemaBounds(asserted({ type: 'integer', minimum: Number.MAX_SAFE_INTEGER })))
      .toBe(`minimum ${Number.MAX_SAFE_INTEGER}`)
    expect(describeJsonSchemaBounds(asserted({ type: 'integer', exclusiveMaximum: Number.MAX_SAFE_INTEGER })))
      .toBe(`exclusiveMaximum ${Number.MAX_SAFE_INTEGER}`)
    expect(check(anyInteger, 2 ** 53)).toEqual([`"value" must be at most ${Number.MAX_SAFE_INTEGER}`])
    expect(check(anyInteger, -(2 ** 53))).toEqual([`"value" must be at least ${Number.MIN_SAFE_INTEGER}`])
    expect(check(anyInteger, Number.MAX_SAFE_INTEGER)).toEqual([])
  })

  it('reads own bounds only', () => {
    const prototype = { minimum: 1, items: { type: 'string', maxLength: 1 } }
    const inherited = Object.assign(Object.create(prototype) as JsonSchemaNode, { type: 'integer' })
    expect(inherited.minimum).toBe(1)
    expect(describeJsonSchemaBounds(inherited)).toBeUndefined()
  })

  it('walks a deeply nested array without recursion', () => {
    const DEPTH = 50_000
    let schema: JsonSchemaNode = { type: 'integer', minimum: 0 }
    for (let level = 0; level < DEPTH; level++) schema = { type: 'array', items: schema }
    const described = describeJsonSchemaBounds(schema)
    expect(described).toHaveLength('items: ()'.length * DEPTH + 'minimum 0'.length)
    expect(described?.startsWith('items: (items: (')).toBe(true)
    expect(described?.endsWith(`items: (minimum 0${')'.repeat(DEPTH)}`)).toBe(true)
  })
})
