import { describe, expect, it } from 'vitest'
import { jsonSchemaToTs, renderToolsSdk } from '@neo/tools/src/ts-types.ts'
import type { ToolSdkSchema } from '@neo/tools/src/ts-types.ts'
import { parameterSchemaSpecToJsonSchema } from '@neo/tools'

describe('jsonSchemaToTs', () => {
  it('maps every unified schema construct', () => {
    const cases: [unknown, string][] = [
      [{ type: 'string' }, 'string'],
      [{ type: 'number' }, 'number'],
      [{ type: 'integer' }, 'number'],
      [{ type: 'boolean' }, 'boolean'],
      [{ type: 'null' }, 'null'],
      [{ type: 'string', enum: ['a', 'b'] }, '"a" | "b"'],
      [{ type: 'number', enum: [1, 2] }, '1 | 2'],
      [{ type: 'integer', const: 2 }, '2'],
      [{ type: 'boolean', const: true }, 'true'],
      [{ type: 'null', const: null }, 'null'],
      [{ type: 'string', enum: ['a', 'b'], const: 'a' }, '"a"'],
      [{ oneOf: [{ type: 'string' }, { type: 'null' }] }, 'string | null'],
      [{ type: 'array', items: { type: 'number' } }, 'number[]'],
      [{ type: 'array', items: { type: 'string', enum: ['x', 'y'] } }, '("x" | "y")[]'],
      [{ type: 'array' }, 'JsonValue[]'],
      [{ type: 'object' }, 'Record<string, JsonValue>'],
      [{ type: 'object', additionalProperties: false }, 'Record<string, never>'],
      [{ type: 'object', properties: {} }, 'Record<string, JsonValue>'],
      [{ type: 'object', properties: {}, additionalProperties: false }, 'Record<string, never>'],
      [{
        type: 'object',
        additionalProperties: false,
        properties: { id: { type: 'integer' }, label: { type: 'string' } },
        required: ['id'],
      }, ['{', '  id: number;', '  label?: string;', '}'].join('\n')],
      [{}, 'JsonValue'],
    ]
    for (const [schema, expected] of cases) {
      expect(jsonSchemaToTs(schema), JSON.stringify(schema)).toBe(expected)
    }
  })

  it('renders objects with required/optional keys, nested shapes, and per-property docs', () => {
    const schema = parameterSchemaSpecToJsonSchema({
      path: { type: 'string', required: true, description: 'Absolute file path' },
      limit: { type: 'number' },
      opts: {
        type: 'object',
        additionalProperties: true,
        properties: { deep: { type: 'boolean', required: true } },
      },
    })
    expect(jsonSchemaToTs(schema)).toBe([
      '{',
      '  /** Absolute file path */',
      '  path: string;',
      '  limit?: number;',
      '  opts?: {',
      '    deep: boolean;',
      '  } & Record<string, JsonValue>;',
      '} & Record<string, JsonValue>',
    ].join('\n'))
  })

  it('keeps the type a bounded value had and states the bounds above its property', () => {
    // A type cannot express a bound: a bounded node renders as it did unbounded.
    expect(jsonSchemaToTs({ type: 'integer', minimum: 1, maximum: 10 })).toBe('number')
    expect(jsonSchemaToTs({ type: 'string', minLength: 1 })).toBe('string')
    expect(jsonSchemaToTs({ type: 'array', maxItems: 3, items: { type: 'string', maxLength: 8 } })).toBe('string[]')
    const schema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        count: { type: 'integer', description: 'How many to return', minimum: 1, maximum: 10 },
        ratio: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
        name: { type: 'string', minLength: 1, maxLength: 64 },
        tags: { type: 'array', maxItems: 5, items: { type: 'string', maxLength: 16 } },
        nested: { type: 'object', additionalProperties: false, properties: { page: { type: 'integer', minimum: 1 } } },
        either: { oneOf: [{ type: 'integer', minimum: 0 }, { type: 'null' }] },
        plain: { type: 'string', description: 'No bounds' },
        id: { type: 'integer', minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
      },
      required: ['count'],
    }
    const rendered = jsonSchemaToTs(schema)
    expect(rendered).toBe([
      '{',
      '  /** How many to return */',
      '  /** Bounds: minimum 1, maximum 10 */',
      '  count: number;',
      '  /** Bounds: exclusiveMinimum 0, exclusiveMaximum 1 */',
      '  ratio?: number;',
      '  /** Bounds: minLength 1, maxLength 64 */',
      '  name?: string;',
      '  /** Bounds: maxItems 5, items: (maxLength 16) */',
      '  tags?: string[];',
      '  nested?: {',
      '    /** Bounds: minimum 1 */',
      '    page?: number;',
      '  };',
      // A bound on a union branch is enforced and not described.
      '  either?: number | null;',
      '  /** No bounds */',
      '  plain?: string;',
      // The safe-integer range a generator writes on every integer is not stated.
      '  id?: number;',
      '}',
    ].join('\n'))
    // The comments are the whole difference from the same schema without bounds.
    const bounds = new Set(['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'minItems', 'maxItems'])
    const unbounded = JSON.parse(JSON.stringify(schema, (key, value: unknown) => (bounds.has(key) ? undefined : value))) as unknown
    expect(rendered.split('\n').filter(line => !line.includes('/** Bounds: ')).join('\n')).toBe(jsonSchemaToTs(unbounded))
    expect(jsonSchemaToTs(unbounded)).not.toContain('Bounds')
  })

  it('is total: unsupported or hostile constructs degrade to unknown, never throw', () => {
    const cases: unknown[] = [
      undefined,
      null,
      42,
      'string-schema',
      { oneOf: [{ type: 'string' }] },
      { $ref: '#/defs/x' },
      { type: 'object', properties: 7 },
      { type: 'object', properties: { bad: { $ref: 'x' } } },
      { type: 'string', enum: [1, 2] },
      { type: 'string', enum: [] },
    ]
    for (const schema of cases) {
      expect(() => jsonSchemaToTs(schema), JSON.stringify(schema)).not.toThrow()
    }
    expect(jsonSchemaToTs({ oneOf: [] })).toBe('unknown')
    expect(jsonSchemaToTs({ type: 'object', properties: 7 })).toBe('unknown')
    expect(jsonSchemaToTs({ type: 'object', properties: { bad: { $ref: 'x' } }, required: ['bad'] })).toBe('unknown')
    expect(jsonSchemaToTs({ type: 'string', enum: [1, 2] })).toBe('unknown')
    expect(jsonSchemaToTs({ type: 'string', enum: [] })).toBe('unknown')
    expect(jsonSchemaToTs({ type: 'object', properties: { a: { type: 'string' } }, required: [7] })).toBe('unknown')
    expect(jsonSchemaToTs({ type: 'object', properties: { weird: 42 } })).toBe('unknown')
  })

  it('escapes a comment-closer inside a description so the generated JSDoc cannot end early', () => {
    const rendered = jsonSchemaToTs({
      type: 'object',
      properties: { glob: { type: 'string', description: 'a pattern like packages/*/tool-*/ over here' } },
    })
    expect(rendered).not.toContain('tool-*/ over')
    expect(rendered).toContain(String.raw`tool-*\/ over`)
  })

  it('renders deeply nested unions without using the JavaScript call stack', () => {
    const depth = 5_000
    let schema: unknown = { type: 'string' }
    for (let index = 0; index < depth; index++) schema = { oneOf: [schema, { type: 'null' }] }

    const rendered = jsonSchemaToTs(schema)

    expect(rendered.startsWith('string | null')).toBe(true)
    expect(rendered.length).toBe('string'.length + depth * ' | null'.length)
  })
})

describe('renderToolsSdk', () => {
  const bash: ToolSdkSchema = {
    name: 'bash',
    description: 'Run a shell command.',
    parameters: parameterSchemaSpecToJsonSchema({ command: { type: 'string', required: true } }) as unknown as Record<string, unknown>,
    output: {
      type: 'object',
      additionalProperties: false,
      properties: { exitCode: { type: 'integer' } },
      required: ['exitCode'],
    },
  }
  const exotic: ToolSdkSchema = {
    name: 'my-mcp.tool',
    description: 'Exotic name.',
    parameters: parameterSchemaSpecToJsonSchema({}) as unknown as Record<string, unknown>,
    output: { type: 'array', items: { type: 'string' } },
  }

  it('declares every tool in lexicographic order with quoted keys for exotic names', () => {
    const text = renderToolsSdk([exotic, bash])
    expect(text).toContain('interface ToolArgsMap {')
    expect(text).toContain('interface ToolOutputMap {')
    expect(text).toContain('type ToolName = keyof ToolOutputMap')
    expect(text).toContain('declare class ToolCallError extends Error')
    expect(text).toContain('readonly toolName: ToolName;')
    expect(text).toContain('declare const tools: {')
    expect(text).toContain('type JsonValue = null | boolean | number | string')
    expect(text.indexOf('bash: {')).toBeGreaterThan(0)
    expect(text).toContain('"my-mcp.tool":')
    expect(text.indexOf('bash:')).toBeLessThan(text.indexOf('"my-mcp.tool":'))
    expect(text).toContain('exitCode: number;')
    expect(text).toContain('"my-mcp.tool": string[];')
    expect(text).toContain('[K in ToolName]: (args: ToolArgsMap[K]) => Promise<ToolOutputMap[K]>;')
    expect(text).toContain('/** Run a shell command. */')
    // The fixed instruction lines the model relies on.
    expect(text).toContain('erasable syntax only')
    expect(text).toContain('rejects with `ToolCallError`')
    expect(text).toContain('MAY overlap under `Promise.all`')
    expect(text).toContain('lossless JSON')
  })

  it('says that nothing a program declares survives to the next call', () => {
    // Every run starts in a fresh worker. A model that takes run_code for a notebook defines a
    // helper in one call and uses it in the next, which fails with a ReferenceError.
    expect(renderToolsSdk([bash])).toContain(
      '\n- Each call runs in a fresh scope: nothing a program declares (variables, functions, imports) persists to the next call'
      + ' — compute it again, or keep in a file what a later program must read.\n\nThe available tools:',
    )
  })

  it('names both required call arguments, not just the program', () => {
    // The schema requires `code` AND `description`; instructions that mention
    // only the program let a model emit `{code}` alone and fail INVALID_ARGS.
    const text = renderToolsSdk([bash])
    expect(text).toContain('`code`')
    expect(text).toContain('`description`')
    expect(text).toContain('two required arguments')
  })

  it('is deterministic: same tool set, byte-identical text regardless of input order', () => {
    expect(renderToolsSdk([bash, exotic])).toBe(renderToolsSdk([exotic, bash]))
    // Equal names sort stably (the comparator's equal arm).
    expect(renderToolsSdk([bash, bash])).toBe(renderToolsSdk([bash, bash]))
  })

  it('renders an empty declaration for an empty tool set', () => {
    const text = renderToolsSdk([])
    expect(text).toContain('interface ToolArgsMap {}')
    expect(text).toContain('interface ToolOutputMap {}')
  })

  it('types a tool whose schemas declare a dialect exactly as the same tool without the declaration', () => {
    const parameters = {
      type: 'object',
      properties: { message: { type: 'string', description: 'Message to echo' }, times: { type: 'integer' } },
      required: ['message'],
    }
    const output = {
      type: 'object' as const,
      properties: { echoed: { type: 'string' as const } },
      required: ['echoed'],
      additionalProperties: false,
    }
    const bare: ToolSdkSchema = { name: 'echo', description: 'Echo a message.', parameters, output }
    const declared = {
      ...bare,
      parameters: { ...parameters, $schema: 'http://json-schema.org/draft-07/schema#' },
      output: { ...output, $schema: 'https://json-schema.org/draft/2020-12/schema' },
    }

    const text = renderToolsSdk([declared])

    expect(text).toBe(renderToolsSdk([bare]))
    expect(text).toContain([
      '  /** Echo a message. */',
      '  echo: {',
      '    /** Message to echo */',
      '    message: string;',
      '    times?: number;',
      '  } & Record<string, JsonValue>;',
    ].join('\n'))
    expect(text).toContain(['  echo: {', '    echoed: string;', '  };'].join('\n'))
    // A keyword the subset does not implement still costs the whole signature.
    const patterned = { ...declared, parameters: { ...declared.parameters, properties: { message: { type: 'string', pattern: '^a' } } } }
    expect(renderToolsSdk([patterned])).toContain('  echo: unknown;')
  })

  it('types a tool whose schemas carry bounds, and states them above each bounded property', () => {
    const tool: ToolSdkSchema = {
      name: 'page',
      description: 'List one page.',
      parameters: {
        type: 'object',
        properties: {
          size: { type: 'integer', description: 'Rows per page', minimum: 1, maximum: 100 },
          query: { type: 'string', minLength: 1 },
        },
        required: ['size'],
      },
      output: {
        type: 'object',
        properties: { rows: { type: 'array', maxItems: 100, items: { type: 'string' } } },
        required: ['rows'],
        additionalProperties: false,
      },
    }
    const text = renderToolsSdk([tool])
    expect(text).toContain([
      '  /** List one page. */',
      '  page: {',
      '    /** Rows per page */',
      '    /** Bounds: minimum 1, maximum 100 */',
      '    size: number;',
      '    /** Bounds: minLength 1 */',
      '    query?: string;',
      '  } & Record<string, JsonValue>;',
    ].join('\n'))
    expect(text).toContain(['  page: {', '    /** Bounds: maxItems 100 */', '    rows: string[];', '  };'].join('\n'))
  })
})
