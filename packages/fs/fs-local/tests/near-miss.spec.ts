/**
 * The diagnosis appended to a literal edit whose `old_string` is not in the file: which near miss
 * it names, what it quotes from the file, and where it stays silent.
 */

import { describe, expect, it } from 'vitest'
import { describeNearMiss } from '../src/near-miss.ts'

const WHITESPACE_ONLY = 'a match that differs only in whitespace or indentation starts at line 1; copy it exactly'

describe('describeNearMiss: whitespace-only near miss', () => {
  it('quotes the text that differs only in whitespace so the retry can copy it', () => {
    const content = 'function a() {\n    return 1\n}\n'
    expect(describeNearMiss(content, 'function a() {\n  return 1\n}'))
      .toBe(`${WHITESPACE_ONLY}:\nfunction a() {\n    return 1\n}`)
  })

  it('does not count the newline that ends old_string as a line of its own', () => {
    // Without that, the window would take in `next_line` and the retry would replace it too.
    expect(describeNearMiss('  value = compute(a)\nnext_line\n', 'value =  compute(a)\n'))
      .toBe(`${WHITESPACE_ONLY}:\n  value = compute(a)`)
  })

  it('reports the line the text is on, not a blank line above it', () => {
    expect(describeNearMiss('header\n\n    value = compute(a)\n\nfooter', '\nvalue =  compute(a)\n\n'))
      .toBe('a match that differs only in whitespace or indentation starts at line 3; copy it exactly:\n    value = compute(a)')
  })

  it('names the line without a quote when the text has more lines than a quote may carry', () => {
    const block = Array.from({ length: 31 }, (_, index) => `    value_${index} = ${index}`)
    const wanted = block.map(line => line.trim()).join('\n')
    expect(describeNearMiss(block.join('\n'), wanted)).toBe(WHITESPACE_ONLY)
  })

  it('names the line without a quote when the text has more characters than a quote may carry', () => {
    const letters = 'x'.repeat(2_100)
    expect(describeNearMiss(`key  =  "${letters}"`, `key = "${letters}"`)).toBe(WHITESPACE_ONLY)
  })
})

describe('describeNearMiss: closest text by shared lines', () => {
  it('quotes the block most lines of old_string agree on', () => {
    const lines = [
      'export function total(items) {',
      '  let sum = 0',
      '  for (const item of items) sum += item.price',
      '  return sum',
      '}',
    ]
    const wanted = [lines[0], lines[1], '  for (const item of items) sum += item.cost', lines[3]].join('\n')
    expect(describeNearMiss(lines.join('\n'), wanted))
      .toBe(`the closest text starts at line 1 (3 of 4 lines match); copy what the file has there:\n${lines.slice(0, 4).join('\n')}`)
  })

  it('counts every line that agrees inside the quoted window, short ones included', () => {
    const lines = ['} else {', '  retry()', '}', 'const total = computeTotal(order, taxRate)']
    // `retry()` and `}` are too short to locate anything, but they are lines the agent got right.
    expect(describeNearMiss(lines.join('\n'), '} else {\nretry()\n}\nconst total = computeTotal(order, taxrate)'))
      .toBe(`the closest text starts at line 1 (3 of 4 lines match); copy what the file has there:\n${lines.join('\n')}`)
  })

  it('prefers the window with the most agreeing lines among several candidates', () => {
    const lines = [
      'alpha_line_one',
      'beta_line_two',
      'gamma_line_three',
      'filler',
      'alpha_line_one',
      'beta_line_two',
      'delta_line_four',
      'seven',
      'eight',
      'nine',
      'omega_line_nine',
    ]
    // Lines 1-2 of old_string sit at file lines 1 and 5; only the window at 5 also has
    // delta_line_four. omega_line_nine points at a third window with a single vote.
    const wanted = 'alpha_line_one\nbeta_line_two\ndelta_line_four\nomega_line_nine'
    expect(describeNearMiss(lines.join('\n'), wanted))
      .toBe(`the closest text starts at line 5 (3 of 4 lines match); copy what the file has there:\n${lines.slice(4, 8).join('\n')}`)
  })

  it('ignores a line found in too many places and one that would start before the file', () => {
    const repeated = Array.from({ length: 21 }, () => 'console.log(value)')
    // console.log(value) locates nothing; unique_marker_line sits above where its position in
    // old_string would put the window. Neither votes, so no shared-line window exists, and the
    // remaining line of old_string resembles nothing in the file.
    const content = ['unique_marker_line', ...repeated].join('\n')
    expect(describeNearMiss(content, 'console.log(value)\nunique_marker_line\nwholly_different_text')).toBeUndefined()
  })
})

describe('describeNearMiss: closest text by the most similar line', () => {
  it('finds the line a single mistyped token came from', () => {
    const content = 'import { tax } from "./tax"\nconst total = computeTotal(order, taxRate)\nexport { total }'
    expect(describeNearMiss(content, 'const total = computeTotal(order, taxrate)'))
      .toBe('the closest text starts at line 2; copy what the file has there:\nconst total = computeTotal(order, taxRate)')
  })

  it('keeps the most similar of several candidate lines', () => {
    const lines = [
      'const total = computeTotal(order, vatRate)',
      'const total = computeTotal(order, taxRate)',
      'const total = computeTotal(cart, taxrate)',
    ]
    expect(describeNearMiss(lines.join('\n'), 'const total = computeTotal(order, taxrate)'))
      .toBe(`the closest text starts at line 2; copy what the file has there:\n${lines[1]}`)
  })

  it('anchors on the longest line of old_string that the file lacks and places the window around it', () => {
    const content = 'something\nconst total = computeTotal(order, taxRate)\ntail'
    // short_one, the long line and tiny_line are all missing; the long line is the anchor and
    // sits second in old_string, so the window starts one line above its match.
    expect(describeNearMiss(content, 'short_one\nconst total = computeTotal(order, taxrate)\ntiny_line'))
      .toBe(`the closest text starts at line 1; copy what the file has there:\n${content}`)
  })

  it('does not anchor on a line the file already has verbatim', () => {
    const repeated = Array.from({ length: 21 }, () => 'console.log(value)')
    const content = [...repeated, 'unique_marker_line'].join('\n')
    expect(describeNearMiss(content, 'console.log(value)\nunique_marker_lime'))
      .toBe('the closest text starts at line 21 (1 of 2 lines match); copy what the file has there:\nconsole.log(value)\nunique_marker_line')
  })

  it('takes over when the only shared line is one the file repeats', () => {
    const lines = [
      'function first() {',
      'return result',
      '}',
      'function second() {',
      'prepare()',
      'const total = computeTotal(order, taxRate)',
      'return result',
      '}',
    ]
    // `return result` votes for two windows alike, which locates nothing; the mistyped line does.
    expect(describeNearMiss(lines.join('\n'), 'const total = computeTotal(order, taxrate)\nreturn result'))
      .toBe(`the closest text starts at line 6 (1 of 2 lines match); copy what the file has there:\n${lines.slice(5, 7).join('\n')}`)
  })

  it('falls back to the similar line when too few lines of old_string are in the file', () => {
    const content = 'first_unique_line\nsecond_unique_line'
    // One of three lines is in the file: not enough for a shared-line window.
    expect(describeNearMiss(content, 'first_unique_line\nabsent_alpha\nthird_unique_line'))
      .toBe(`the closest text starts at line 1 (1 of 3 lines match); copy what the file has there:\n${content}`)
  })
})

describe('describeNearMiss: copied read prefixes', () => {
  it('says so when every line carries a consecutive "N: " prefix and the text without them is in the file', () => {
    expect(describeNearMiss('alpha\nbeta\n', '1: alpha\n2: beta'))
      .toBe('old_string carries the "N: " line-number prefixes that read adds; pass the text without them')
  })

  it('says so when the prefixed text also ends in a newline', () => {
    expect(describeNearMiss('alpha\nbeta\n', '1: alpha\n2: beta\n'))
      .toBe('old_string carries the "N: " line-number prefixes that read adds; pass the text without them')
  })

  it('gives no such advice when the text without the prefixes is not in the file either', () => {
    expect(describeNearMiss('alpha\nbeta\n', '1: gamma\n2: delta')).toBeUndefined()
  })
})

describe('describeNearMiss: no diagnosis', () => {
  it('stays silent when nothing in the file resembles old_string', () => {
    expect(describeNearMiss('alpha_line_one\nbeta_line_two', 'wholly_different_text')).toBeUndefined()
  })

  it('stays silent when old_string has no line long enough to locate', () => {
    expect(describeNearMiss('a b c', 'zzz')).toBeUndefined()
  })

  it('stays silent for an old_string that is only whitespace', () => {
    expect(describeNearMiss('a b c', '   ')).toBeUndefined()
  })

  it('stays silent past the scan budget instead of stalling the failure path', () => {
    const wanted = Array.from({ length: 20 }, () => '  line').join('\n')
    expect(describeNearMiss('line\n'.repeat(200_000), wanted)).toBeUndefined()
  })
})
