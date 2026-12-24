import { stripTypeScriptTypes } from 'node:module'
import { describe, expect, it } from 'vitest'
import { describeStripFailure } from '../src/syntax-failure.ts'

/** The wrapper `run()` strips a program in; the line the parser reports counts its first line. */
const WRAPPER = { prefix: 'async function __neo_program__() {\n', suffix: '\n}' }

const NOT_RUN = 'The program did not run. Fix this and send the whole program again.'

const HINT_STRING
  = ' If the text the parser stopped at was meant to be inside a string, that string ended earlier than intended: '
    + 'a \'...\' or "..." literal cannot contain a line break or its own quote character unescaped. '
    + 'Put multi-line text in a backtick template literal, escaping any backtick or ${ inside it.'

const HINT_BACKSLASH
  = ' A backslash is not valid here, outside a string, template or regular expression. Either the string it was meant '
    + 'to be in ended earlier than intended, at an unescaped quote or backtick, or the program was escaped twice: '
    + 'in that case write a plain quote where \\" appears and a real line break where \\n appears.'

/** Describe the failure the REAL parser raises for `program`: the decoration under test is Node's, not a fixture. */
function failureOf(program: string): string {
  try {
    stripTypeScriptTypes(WRAPPER.prefix + program + WRAPPER.suffix)
  } catch (error: unknown) {
    return describeStripFailure(error, program, WRAPPER)
  }
  throw new Error('the program parsed')
}

/** The excerpt rows of a description: everything between its first line and its closing paragraph. */
function excerptOf(description: string): string[] {
  return description.split('\n').slice(1, -1)
}

/** A syntax error with a decorated stack the parser never produced. */
function decorated(message: string, head: string): Error {
  const error = new SyntaxError(message)
  error.stack = `${head}\n\nSyntaxError: ${message}\n    at somewhere`
  return error
}

describe('describeStripFailure — where the parser stopped', () => {
  it('places the failure on the program line, under the rejected span', () => {
    const description = failureOf("const a = 1\nconst b = 2\nconst r = await tools.bash({ command: 'ls' description: 'x' })\nreturn r")
    expect(description.split('\n')).toEqual([
      "Expected ',', got 'ident' (line 3 of the program)",
      '2 | const b = 2',
      "3 | const r = await tools.bash({ command: 'ls' description: 'x' })",
      '  |                                            ^^^^^^^^^^^',
      `${NOT_RUN}${HINT_STRING}`,
    ])
    expect(description).not.toContain('__neo_program__')
  })

  it('shows no line before the first one: the wrapper is not part of the program', () => {
    expect(excerptOf(failureOf('const r = f({ a: 1 b: 2 })\nreturn r'))).toEqual([
      '1 | const r = f({ a: 1 b: 2 })',
      '  |                    ^',
    ])
  })

  it('aligns the gutter on the widest line number shown', () => {
    const program = `${'const a = 1\n'.repeat(9)}const r = f({ a: 1 b: 2 })`
    expect(excerptOf(failureOf(program))).toEqual([
      ' 9 | const a = 1',
      '10 | const r = f({ a: 1 b: 2 })',
      '   |                    ^',
    ])
  })

  it('renders tabs to the parser\'s tab stops, so the carets stay under the span', () => {
    expect(excerptOf(failureOf('if (ok) {\n\tconst a\t= 1\n\t\tconst r = f({ a: 1 b: 2 })\n}'))).toEqual([
      '2 |     const a = 1',
      '3 |         const r = f({ a: 1 b: 2 })',
      '  |                            ^',
    ])
  })

  it('counts a CRLF as one line break and keeps the CR out of the excerpt', () => {
    expect(failureOf('const a = 1\r\nconst r = f({ a: 1 b: 2 })\r\nreturn r').split('\n').slice(0, 4)).toEqual([
      "Expected ',', got 'ident' (line 2 of the program)",
      '1 | const a = 1',
      '2 | const r = f({ a: 1 b: 2 })',
      '  |                    ^',
    ])
  })

  it('counts a lone CR as a line break, as the parser does, and draws no carets under a line it printed differently', () => {
    expect(failureOf('const a = 1\rconst r = f({ a: 1 b: 2 })').split('\n')).toEqual([
      "Expected ',', got 'ident' (line 2 of the program)",
      '1 | const a = 1',
      '2 | const r = f({ a: 1 b: 2 })',
      `${NOT_RUN}${HINT_STRING}`,
    ])
  })

  it('keeps the carets the parser drew when a line with wide characters fits whole', () => {
    // The carets are placed by display column: three wide characters push them three columns past the string index.
    expect(excerptOf(failureOf("const s = '日本語'; const r = f({ a: 1 b: 2 })"))).toEqual([
      "1 | const s = '日本語'; const r = f({ a: 1 b: 2 })",
      '  |                                        ^',
    ])
  })

  it('keeps the carets under a last line that ends in spaces', () => {
    // The parser prints the line with its trailing spaces, and the carets are matched against what it printed.
    expect(excerptOf(failureOf('const a = 1\n  const r = f({ a: 1 b: 2 })  \n'))).toEqual([
      '1 | const a = 1',
      '2 |   const r = f({ a: 1 b: 2 })  ',
      '  |                      ^',
    ])
  })

  it('keeps the parser\'s carets whole under a line that fits in characters and not in columns', () => {
    // 100 wide characters put the caret 100 columns past its string index, beyond the columns an excerpt row carries.
    const program = `const s = '${'日'.repeat(100)}'; const r = f({ a: 1 b: 2 })`
    expect(program.length).toBeLessThan(160)
    expect(excerptOf(failureOf(program))).toEqual([
      `1 | ${program}`,
      `  | ${' '.repeat(program.indexOf('b: 2') + 100)}^`,
    ])
  })

  it('reports where a span that crosses lines starts, without carets and without guessing at a cause', () => {
    expect(failureOf('const a = 1\nconst s = `abc\nline two\nline three').split('\n')).toEqual([
      'Unterminated template (line 2 of the program)',
      '1 | const a = 1',
      '2 | const s = `abc',
      NOT_RUN,
    ])
  })

  it('draws no carets when the line the parser printed is not the one found in the program', () => {
    const error = decorated('Expected a semicolon', ':3\nconst a = 1\nsomething else\n   ^^^')
    expect(describeStripFailure(error, 'const a = 1\nconst b = 2', WRAPPER).split('\n')).toEqual([
      'Expected a semicolon (line 2 of the program)',
      '1 | const a = 1',
      '2 | const b = 2',
      `${NOT_RUN}${HINT_STRING}`,
    ])
  })
})

describe('describeStripFailure — long lines', () => {
  const long = (filler: string): string => `const s = '${filler}'; const r = f({ a: 1 b: 2 }); const t = '${'z'.repeat(300)}'`

  it('windows a long line around the mark and moves the carets with it', () => {
    const [line, carets, ...rest] = excerptOf(failureOf(long('a'.repeat(400))))
    expect(rest).toEqual([])
    expect(line).toMatch(/^1 \| …a+'; const r = f\(\{ a: 1 b: 2 \}\); const t = 'z+…$/)
    // "1 | " and the leading ellipsis, then exactly the window and the trailing ellipsis.
    expect(line).toHaveLength(4 + 1 + 160 + 1)
    expect(carets).toBe(`  | ${' '.repeat(1 + 110)}^`)
    expect(line?.slice(4 + 1 + 110)).toMatch(/^b: 2/)
  })

  it('cuts only the right side when the mark is near the start', () => {
    const [line, carets] = excerptOf(failureOf(`const r = f({ a: 1 b: 2 }); const t = '${'z'.repeat(300)}'`))
    expect(line).toMatch(/^1 \| const r = f\(\{ a: 1 b: 2 \}\); const t = 'z+…$/)
    expect(carets).toBe('  |                    ^')
  })

  it('keeps the end of the line in view when the mark is near it', () => {
    const [line, carets] = excerptOf(failureOf(`const s = '${'a'.repeat(400)}'; const r = f({ a: 1 b: 2 })`))
    expect(line).toMatch(/^1 \| …a+'; const r = f\(\{ a: 1 b: 2 \}\)$/)
    expect(line).toHaveLength(4 + 1 + 160)
    expect(carets).toBe(`  | ${' '.repeat(1 + 160 - 'b: 2 })'.length)}^`)
  })

  it('keeps a caret the parser put just past the end of a windowed line', () => {
    const [line, carets, ...rest] = excerptOf(failureOf(`const s = '${'a'.repeat(300)}'; const t = 0x`))
    expect(rest).toEqual([])
    expect(line).toMatch(/^1 \| …a+'; const t = 0x$/)
    expect(line).toHaveLength(4 + 1 + 160)
    expect(carets).toBe(`  | ${' '.repeat(1 + 160)}^`)
  })

  it('treats every character of its single-column class as one column, as the parser does', () => {
    // If the parser drew any of these wider or narrower, the carets would land beside the span after the cut.
    const ranges: [number, number][] = [[0x20, 0x7e], [0xa0, 0xac], [0xae, 0x2ff], [0x2010, 0x2027], [0x2030, 0x205e], [0x2190, 0x22ff]]
    for (const [first, last] of ranges) {
      let filler = ''
      for (let code = first; code <= last; code++) {
        // The quote and the backslash would end or escape the literal the filler sits in.
        if (code !== 0x27 && code !== 0x5c) filler += String.fromCharCode(code)
      }
      const [line, carets, ...rest] = excerptOf(failureOf(long(filler.repeat(Math.ceil(300 / filler.length)))))
      expect(rest).toEqual([])
      expect(line).toContain('b: 2 }); const t')
      expect(carets?.indexOf('^')).toBe(line?.indexOf('b: 2 }); const t'))
    }
  })

  it('draws no carets under a windowed line with a wide character before the mark', () => {
    expect(excerptOf(failureOf(long(`日${'a'.repeat(400)}`)))).toEqual([
      expect.stringMatching(/^1 \| …a+'; const r = f\(\{ a: 1 b: 2 \}\); const t = 'z+…$/),
    ])
  })

  it('still moves the carets with the window when the wide character comes after the mark', () => {
    const [line, carets, ...rest] = excerptOf(failureOf(`const s = '${'a'.repeat(400)}'; const r = f({ a: 1 b: 2 }); const t = '日${'z'.repeat(300)}'`))
    expect(rest).toEqual([])
    expect(carets).toBe(`  | ${' '.repeat(1 + 110)}^`)
    expect(line?.slice(4 + 1 + 110)).toMatch(/^b: 2/)
  })

  it('aims the window at the mark when wide or zero-width characters come before it', () => {
    // 200 of each: a width off by one column per character would push the mark out of the window.
    const units = ['日', 'あ', '한', 'Ａ', '。', '😀', '✅', '🇵🇾', 'e\u0301', 'a\u200b', '\u1112\u1161']
    for (const unit of units) {
      const [line, ...rest] = excerptOf(failureOf(long(unit.repeat(200))))
      expect(rest).toEqual([])
      expect(line).toMatch(/^1 \| ….*'; const r = f\(\{ a: 1 b: 2 \}\); const t = 'z+…$/u)
    }
  })

  it('never cuts past the end of a line whose carets sit beyond its text', () => {
    // 400 wide characters put the display column 400 past the string index, beyond the end of the line.
    expect(excerptOf(failureOf(`const s = '${'日'.repeat(400)}'; const r = f({ a: 1 b: 2 })`))).toEqual([
      expect.stringMatching(/^1 \| …日+'; const r = f\(\{ a: 1 b: 2 \}\)$/),
    ])
  })

  it('shows both ends of a long line whose rejected span has no column', () => {
    const [line, ...rest] = excerptOf(failureOf(`await tools.write({ path: '${'p'.repeat(300)}', content: \`abc })`))
    expect(rest).toEqual([])
    expect(line).toMatch(/^1 \| await tools\.write\(\{ path: 'p+…p+', content: `abc \}\)$/)
    expect(line).toHaveLength(4 + 80 + 1 + 80)
  })

  it('keeps the end of a long line before the offending one', () => {
    const [before] = excerptOf(failureOf(`const s = '${'a'.repeat(300)}' + tail\nconst r = f({ a: 1 b: 2 })`))
    expect(before).toMatch(/^1 \| …a+' \+ tail$/)
    expect(before).toHaveLength(4 + 1 + 160)
  })

  it('keeps the last columns of a line before that is short in characters and long in tabs', () => {
    const [before] = excerptOf(failureOf(`${'\t'.repeat(100)}const a = 1\nconst r = f({ a: 1 b: 2 })`))
    expect(before).toBe(`1 | …${' '.repeat(160 - 'const a = 1'.length)}const a = 1`)
  })

  it('never leaves half of a surrogate pair at a cut', () => {
    // 204 units: the cut 160 from the end falls between the two halves of a pair.
    const description = failureOf(`// ${'😀'.repeat(100)}x\nconst r = f({ a: 1 b: 2 })`)
    expect(description.isWellFormed()).toBe(true)
    expect(excerptOf(description)[0]).toMatch(/^1 \| …\ufffd(?:😀)+x$/u)
  })
})

describe('describeStripFailure — programs whose brackets do not balance', () => {
  const EARLY_END = 'The program ends too early: something it opens is never closed, or its last statement is unfinished'
  const EARLY_END_ADVICE
    = 'The program did not run. It is executed exactly as sent and nothing is appended to it: finish the last statement and close '
      + 'every call, bracket, quote or backtick still open. Then send the whole program again.'

  it('shows where the program stops instead of the wrapper brace the parser points at', () => {
    const program = "const r = await tools.bash({ command: \"grep -E 'a|b' x.log | tail -5\", description:"
    expect(failureOf(program).split('\n')).toEqual([
      `${EARLY_END} (parser: Expression expected). It stops on line 1:`,
      `1 | ${program}`,
      EARLY_END_ADVICE,
    ])
  })

  it('points at the last line that has text, past trailing blank lines', () => {
    expect(failureOf("const a = 1\nconst r = f({\n\tcommand: 'ls',\n\n  \n").split('\n').slice(0, 2)).toEqual([
      `${EARLY_END} (parser: Expected ',', got '<eof>'). It stops on line 3:`,
      "3 |     command: 'ls',",
    ])
  })

  it('finds the last line after a lone CR, and is not misled by a CR that ends the program', () => {
    expect(failureOf('const a = 1\rconst r = f(').split('\n')[1]).toBe('2 | const r = f(')
    // The trailing CR pairs with the wrapper's own line break, so the parser reports a line the program seems to have.
    expect(failureOf('const r = f(\r').split('\n').slice(0, 2)).toEqual([
      `${EARLY_END} (parser: Expression expected). It stops on line 1:`,
      '1 | const r = f(',
    ])
  })

  it('keeps the end of a long last line', () => {
    const row = failureOf(`const r = f({ text: '${'a'.repeat(300)}', description:`).split('\n')[1]
    expect(row).toMatch(/^1 \| …a+', description:$/)
    expect(row).toHaveLength(4 + 1 + 160)
  })

  it('says a closing brace is one too many when the program closes the wrapper itself', () => {
    const advice = 'The program did not run. Remove that } or restore the { it was meant to close, and send the whole program again.'
    for (const program of ['const a = 1\nreturn a\n}', 'if (x) {\n  a()\n}\n}\nreturn 1', 'return 1 }', 'a() }\nb()']) {
      expect(failureOf(program).split('\n')).toEqual([
        expect.stringMatching(/^The program has a closing \} too many: one of its \} closes nothing the program opened \(parser: .+\)\.$/),
        advice,
      ])
    }
  })
})

describe('describeStripFailure — what to do about it', () => {
  it('explains erasable-only TypeScript for syntax strip mode cannot remove', () => {
    expect(failureOf('enum Color { Red }\nreturn Color.Red').split('\n')).toEqual([
      'TypeScript enum is not supported in strip-only mode (line 1 of the program)',
      '1 | enum Color { Red }',
      '  | ^^^^^^^^^^^^^^^^^^',
      `${NOT_RUN} Only TypeScript that leaves nothing behind when its types are erased runs here: write this construct in plain JavaScript.`,
    ])
  })

  it('names double escaping when the rejected character is a backslash in code', () => {
    expect(failureOf('const r = await tools.write({ path: \\"a.txt\\", content: \\"x\\" })').split('\n')).toEqual([
      'Expected unicode escape (line 1 of the program)',
      '1 | const r = await tools.write({ path: \\"a.txt\\", content: \\"x\\" })',
      '  |                                     ^',
      `${NOT_RUN}${HINT_BACKSLASH}`,
    ])
  })

  it('names double escaping whatever else is on the line', () => {
    for (const program of ["f(\\\"x\\\"); const s = '日本語'", "const s = '日本語'; f(\\\"x\\\")", 'f(\\"x\\")   ']) {
      expect(failureOf(program).split('\n').at(-1)).toBe(`${NOT_RUN}${HINT_BACKSLASH}`)
    }
    // Without carets (the parser printed the line differently) the lexer's message is enough.
    expect(failureOf('const a = 1\rf(\\"x\\")').split('\n')).toEqual([
      'Expected unicode escape (line 2 of the program)',
      '1 | const a = 1',
      '2 | f(\\"x\\")',
      `${NOT_RUN}${HINT_BACKSLASH}`,
    ])
  })

  it('gives the same advice when an unescaped quote left the backslash in code', () => {
    // Not escaped twice: the string closed at its second quote. The advice names both causes.
    expect(failureOf('const s = "grep -rn "\\bfoo\\b" src"').split('\n')).toEqual([
      'Expected unicode escape (line 1 of the program)',
      '1 | const s = "grep -rn "\\bfoo\\b" src"',
      '  |                      ^',
      `${NOT_RUN}${HINT_BACKSLASH}`,
    ])
    expect(HINT_BACKSLASH).toContain('ended earlier than intended')
  })

  it('names double escaping when the parser was asking for another token and the lexer\'s message is lost', () => {
    expect(failureOf('f("a" \\"b\\")').split('\n')).toEqual([
      "Expected ',', got '<lexing error>' (line 1 of the program)",
      '1 | f("a" \\"b\\")',
      '  |       ^',
      `${NOT_RUN}${HINT_BACKSLASH}`,
    ])
    // The same after wide characters, where the marked character is found by estimate.
    expect(failureOf("f('日本語' \\\"b\\\")").split('\n').at(-1)).toBe(`${NOT_RUN}${HINT_BACKSLASH}`)
    // An escaped line break between two statements: the parser wanted the end of the first one.
    expect(failureOf('await f() \\n return 1').split('\n')).toEqual([
      "Expected ';', '}' or <eof> (line 1 of the program)",
      '1 | await f() \\n return 1',
      '  |           ^',
      `${NOT_RUN}${HINT_BACKSLASH}`,
    ])
  })

  it('does not blame double escaping for a bad escape inside a string', () => {
    const [message, line, carets, advice, ...rest] = failureOf('const p = "C:\\users\\me"').split('\n')
    expect(rest).toEqual([])
    expect(message).toBe('Bad character escape sequence, expected 4 hex characters (line 1 of the program)')
    expect(line).toBe('1 | const p = "C:\\users\\me"')
    // Under the backslash that starts the bad escape, inside the string.
    expect(carets).toBe(`  | ${' '.repeat('const p = "C:'.length)}^^`)
    expect(advice).toBe(NOT_RUN)
  })

  it('points at the string that ended early for a line break inside quotes', () => {
    expect(failureOf('const r = await tools.bash({ command: "cat > f.txt <<EOF\nhola\nEOF", description: "write" })').split('\n')).toEqual([
      "Expected ',', got 'ident' (line 2 of the program)",
      '1 | const r = await tools.bash({ command: "cat > f.txt <<EOF',
      '2 | hola',
      '  | ^^^^',
      `${NOT_RUN}${HINT_STRING}`,
    ])
  })

  it('adds no advice to a message that names its own cause', () => {
    expect(failureOf("import fs from 'node:fs'\nreturn fs").split('\n')).toEqual([
      "'import', and 'export' cannot be used outside of module code (line 1 of the program)",
      "1 | import fs from 'node:fs'",
      '  | ^^^^^^',
      NOT_RUN,
    ])
  })

  it('gives the string hint to a located error that carries no error code', () => {
    const error = decorated('Expected a semicolon', ':2\nprefix\nconst a = 1 2\n            ^')
    expect(describeStripFailure(error, 'const a = 1 2', WRAPPER).split('\n')).toEqual([
      'Expected a semicolon (line 1 of the program)',
      '1 | const a = 1 2',
      '  |             ^',
      `${NOT_RUN}${HINT_STRING}`,
    ])
  })
})

describe('describeStripFailure — errors without a location', () => {
  it('keeps the bare message when the stack is not decorated', () => {
    expect(describeStripFailure(new SyntaxError('Unexpected token'), 'return 1', WRAPPER)).toBe(`Unexpected token\n${NOT_RUN}`)
  })

  it('keeps the bare message when the error has no stack at all', () => {
    const error = new SyntaxError('Unexpected token')
    delete error.stack
    expect(describeStripFailure(error, 'return 1', WRAPPER)).toBe(`Unexpected token\n${NOT_RUN}`)
  })

  it('stringifies a thrown value that is not an Error', () => {
    expect(describeStripFailure('raw', 'return 1', WRAPPER)).toBe('raw')
  })
})
