/**
 * Acceptance paths of `verify-retired-names`, each on a temporary git
 * repository: every retired spelling fails in content and in a path, letters
 * that only coincide do not, untracked and non-text content is never read, a
 * path entry exempts, a count entry holds a file to its exact number, an
 * allowlist that no longer matches the tree fails, and the program's exit
 * status follows the report.
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RetiredNameAllowlist } from './retired-names-allowlist.ts'
import { inspectRetiredNames, renderRetiredNameReport } from './verify-retired-names.ts'

const ALLOWLIST_FILE = 'scripts/retired-names-allowlist.ts'
const NOTHING_ALLOWED: RetiredNameAllowlist = { paths: [], counts: [] }

type Files = Record<string, string | Uint8Array>

const roots: string[] = []

// A hook or `git rebase --exec` exports GIT_DIR and GIT_INDEX_FILE, which would aim
// every git call below, and the gate's own, at the repository that runs the tests.
// The user's and the system's git configuration stay out as well.
beforeEach(() => {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith('GIT_')) vi.stubEnv(name, undefined)
  }
  vi.stubEnv('GIT_CONFIG_GLOBAL', join(temporaryDirectory(), 'gitconfig'))
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
})

afterEach(() => {
  vi.unstubAllEnvs()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function git(root: string, args: string[], input?: string): string {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'] })
}

function write(root: string, file: string, content: string | Uint8Array): void {
  mkdirSync(dirname(join(root, file)), { recursive: true })
  writeFileSync(join(root, file), content)
}

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'neo-retired-names-'))
  roots.push(directory)
  return directory
}

/**
 * Create a git repository whose index holds exactly `files`.
 * @param files - content by repository-relative path.
 * @returns the repository root.
 */
function repository(files: Files): string {
  const root = temporaryDirectory()
  git(root, ['init', '--quiet'])
  for (const [file, content] of Object.entries(files)) write(root, file, content)
  // --force: the user's default excludes file is read even without their configuration.
  git(root, ['add', '--all', '--force'])
  return root
}

function failuresOf(files: Files, allowlist: RetiredNameAllowlist = NOTHING_ALLOWED): string[] {
  return inspectRetiredNames(repository(files), allowlist).failures
}

describe('retired spellings in content', () => {
  it.each([
    ['the vendor name in lower case', 'see deepseek-harness', 'deepseek'],
    ['the vendor name in mixed case', 'Copyright DeepSeek', 'DeepSeek'],
    ['the vendor name in upper case', 'DEEPSEEK_API_KEY=', 'DEEPSEEK'],
    ['the npm scope', "from '@deepseek-ai/core'", 'deepseek'],
    ['the package prefix', "name: 'dsh-tool-bash'", 'dsh'],
    ['the command', '$ dsh --profile web', 'dsh'],
    ['the web prefix', 'var(--dsw-alias-bg)', 'dsw'],
    ['a PascalCase identifier', 'function parseDshArgs() {}', 'Dsh'],
    ['a PascalCase web identifier', 'class DswPanel {}', 'Dsw'],
    ['the environment prefix', 'process.env.DSH_HOME', 'DSH'],
    ['the upper-case web prefix', 'DSW_THEME=dark', 'DSW'],
    ['the CSS custom-property prefix', 'color: var(--ds-font-family-code);', '--ds-'],
    ['the data-attribute prefix', '<html data-ds-dark-theme>', 'data-ds-'],
  ])('reports %s', (_label, line, match) => {
    expect(failuresOf({ 'src/a.ts': `a clean first line\n${line}\n` })).toEqual([
      `src/a.ts:2: ${JSON.stringify(match)} in ${JSON.stringify(line)}`,
    ])
  })

  it('reports every occurrence with its own line, in file order', () => {
    const content = 'dsh-a and DSH_B and deepseek\n\nclean\n--ds-x\r\nlast dsw'
    expect(failuresOf({ 'src/a.ts': content })).toEqual([
      'src/a.ts:1: "dsh" in "dsh-a and DSH_B and deepseek"',
      'src/a.ts:1: "DSH" in "dsh-a and DSH_B and deepseek"',
      'src/a.ts:1: "deepseek" in "dsh-a and DSH_B and deepseek"',
      'src/a.ts:4: "--ds-" in "--ds-x"',
      'src/a.ts:5: "dsw" in "last dsw"',
    ])
  })

  it('shows only the part of a long line around the match', () => {
    const line = `${'a'.repeat(100)} dsh-one ${'b'.repeat(100)}`
    expect(failuresOf({ 'fixtures/session.jsonl': `${line}\n` })).toEqual([
      `fixtures/session.jsonl:1: "dsh" in "${'a'.repeat(39)} dsh-one ${'b'.repeat(35)}"`,
    ])
  })
})

describe('letters that only coincide with a retired spelling', () => {
  it('accepts camelCase boundaries and ordinary words in any casing', () => {
    const content = [
      'headSha endsWith CardShell fieldsWith IDsHere',
      'handshake Handshake HANDSHAKE handshaking handshakes',
      'spreadsheet Spreadsheets spreadsheetml SPREADSHEET',
      'name.endswith(suffix) ENDSWITH',
      'words-with-dashes kids-show --dsx- data-dsx- deep-seek',
      '',
    ].join('\n')
    expect(failuresOf({ 'src/a.ts': content, 'snapshots/handshake/input.json': '{}\n' })).toEqual([])
  })

  it('reports a name that only sits beside an ordinary word', () => {
    expect(failuresOf({ 'src/a.ts': 'handshakedsh\ndshandshake\nendswithdsw\n' })).toEqual([
      'src/a.ts:1: "dsh" in "handshakedsh"',
      'src/a.ts:2: "dsh" in "dshandshake"',
      'src/a.ts:3: "dsw" in "endswithdsw"',
    ])
  })
})

describe('retired spellings a left-hand word boundary would hide', () => {
  it('reports a name glued to the letters before it', () => {
    expect(failuresOf({ 'src/a.ts': 'load Skilldsh-tool-skill here\n' })).toEqual([
      'src/a.ts:1: "dsh" in "load Skilldsh-tool-skill here"',
    ])
  })

  it('reports a name behind a string escape', () => {
    const line = JSON.stringify({ text: 'run\ndsh --help\tdsw\rdsh' })
    expect(line).toContain(String.raw`\ndsh`)
    expect(failuresOf({ 'fixtures/input.json': `${line}\n` })).toEqual([
      `fixtures/input.json:1: "dsh" in ${JSON.stringify(line)}`,
      `fixtures/input.json:1: "dsw" in ${JSON.stringify(line)}`,
      `fixtures/input.json:1: "dsh" in ${JSON.stringify(line)}`,
    ])
  })
})

describe('retired spellings in paths', () => {
  it.each([
    ['a file name', 'docs/dsh-guide.md', 'dsh'],
    ['a directory name', 'packages/deepseek-provider/index.ts', 'deepseek'],
    ['an upper-case name', 'DSH_NOTES.txt', 'DSH'],
    ['a PascalCase name', 'src/DswPanel.tsx', 'Dsw'],
    ['a CSS-prefix name', 'styles/--ds-tokens.css', '--ds-'],
    ['a data-attribute name', 'fixtures/data-ds-theme.html', 'data-ds-'],
    ['a name glued to letters', 'skills/Skilldsh-tool/SKILL.md', 'dsh'],
  ])('reports %s', (_label, file, match) => {
    expect(failuresOf({ [file]: 'clean\n' })).toEqual([`${file}: ${JSON.stringify(match)} in the path`])
  })

  it('reports each tracked file under a retired directory name, path before content', () => {
    expect(failuresOf({ 'dsh-old/a.ts': 'clean\n', 'dsh-old/b.ts': 'DSH_HOME\n' })).toEqual([
      'dsh-old/a.ts: "dsh" in the path',
      'dsh-old/b.ts: "dsh" in the path',
      'dsh-old/b.ts:1: "DSH" in "DSH_HOME"',
    ])
  })
})

describe('content the gate cannot or must not read', () => {
  it('checks only the path of a file that is not UTF-8', () => {
    const bytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]), Buffer.from('dsh deepseek')])
    expect(failuresOf({ 'assets/logo.png': bytes, 'assets/dsh.png': bytes })).toEqual([
      'assets/dsh.png: "dsh" in the path',
    ])
  })

  it('reads a text file that holds a NUL byte', () => {
    expect(failuresOf({ 'src/a.ts': "const end = '\0'\nconst label = 'dsh-tool-skill'\n" })).toEqual([
      'src/a.ts:2: "dsh" in "const label = \'dsh-tool-skill\'"',
    ])
  })

  it('never reads an untracked file', () => {
    const root = repository({ 'src/a.ts': 'clean\n' })
    write(root, 'notes/untracked.md', 'dsh\n')
    write(root, 'dsh-untracked/file.md', 'clean\n')
    expect(inspectRetiredNames(root, NOTHING_ALLOWED)).toEqual({
      checkedFiles: 1,
      exemptFiles: 0,
      allowedOccurrences: 0,
      failures: [],
    })
  })

  it('checks only the path of a tracked file that is gone from the working tree', () => {
    const root = repository({ 'src/a.ts': 'dsh\n', 'src/dsh-b.ts': 'clean\n' })
    rmSync(join(root, 'src/a.ts'))
    rmSync(join(root, 'src/dsh-b.ts'))
    expect(inspectRetiredNames(root, NOTHING_ALLOWED).failures).toEqual(['src/dsh-b.ts: "dsh" in the path'])
  })

  it.skipIf(process.platform === 'win32')('does not read through a tracked symbolic link', () => {
    const outside = temporaryDirectory()
    write(outside, 'target.md', 'dsh\n')
    const root = repository({ 'real/a.md': 'clean\n' })
    symlinkSync(join(outside, 'target.md'), join(root, 'link-to-file'))
    symlinkSync('real', join(root, 'link-to-directory'))
    git(root, ['add', '--all'])
    expect(inspectRetiredNames(root, NOTHING_ALLOWED)).toEqual({
      checkedFiles: 3,
      exemptFiles: 0,
      allowedOccurrences: 0,
      failures: [],
    })
  })

  it('checks an unmerged path once', () => {
    const root = repository({ 'src/a.ts': 'dsh\n' })
    const blob = git(root, ['hash-object', '-w', 'src/a.ts']).trim()
    const stages = [1, 2, 3].map(stage => `100644 ${blob} ${stage}\tsrc/a.ts\n`)
    git(root, ['update-index', '--index-info'], [`0 ${'0'.repeat(40)}\tsrc/a.ts\n`, ...stages].join(''))
    expect(git(root, ['ls-files']).trim().split('\n')).toHaveLength(3)
    expect(inspectRetiredNames(root, NOTHING_ALLOWED)).toMatchObject({
      checkedFiles: 1,
      failures: ['src/a.ts:1: "dsh" in "dsh"'],
    })
  })
})

describe('path entries', () => {
  it('exempts an exact file and everything under a directory prefix', () => {
    const root = repository({ 'LICENSE': 'Copyright DeepSeek\n', 'vendor/pkg/dsh.ts': 'dsh\n', 'src/a.ts': 'clean\n' })
    const allowlist: RetiredNameAllowlist = {
      paths: [{ path: 'LICENSE', reason: 'licence text' }, { path: 'vendor/', reason: 'vendored source' }],
      counts: [],
    }
    expect(inspectRetiredNames(root, allowlist)).toEqual({
      checkedFiles: 1,
      exemptFiles: 2,
      allowedOccurrences: 0,
      failures: [],
    })
  })

  it('does not stretch an entry over a path that only starts the same way', () => {
    const files = { 'LICENSE': 'clean\n', 'LICENSE.md': 'deepseek\n', 'vendor/a.ts': 'clean\n', 'vendored.ts': 'dsh\n' }
    const allowlist: RetiredNameAllowlist = {
      paths: [{ path: 'LICENSE', reason: 'licence text' }, { path: 'vendor/', reason: 'vendored source' }],
      counts: [],
    }
    expect(failuresOf(files, allowlist)).toEqual([
      'LICENSE.md:1: "deepseek" in "deepseek"',
      'vendored.ts:1: "dsh" in "dsh"',
    ])
  })

  it('fails on an entry that matches no tracked file, and on one without a reason', () => {
    const allowlist: RetiredNameAllowlist = {
      paths: [{ path: 'vendor/', reason: ' ' }, { path: 'patches/', reason: 'dependency patches' }],
      counts: [],
    }
    expect(failuresOf({ 'vendor/a.ts': 'dsh\n' }, allowlist)).toEqual([
      `${ALLOWLIST_FILE}: path entry "vendor/" has no reason.`,
      `${ALLOWLIST_FILE}: path entry "patches/" matches no tracked file; delete it.`,
    ])
  })
})

describe('count entries', () => {
  const file = 'src/compat.ts'
  const expecting = (count: number): RetiredNameAllowlist => ({
    paths: [],
    counts: [{ file, count, reason: 'reads the key an earlier build wrote' }],
  })

  it('accepts the exact number of occurrences', () => {
    const root = repository({ [file]: "read('neo.key') ?? read('dsh.key') ?? read('DSH_KEY')\n" })
    expect(inspectRetiredNames(root, expecting(2))).toEqual({
      checkedFiles: 1,
      exemptFiles: 0,
      allowedOccurrences: 2,
      failures: [],
    })
  })

  it('fails when the file gains an occurrence, and lists what the file holds now', () => {
    expect(failuresOf({ [file]: 'dsh.one\ndsh.two\ndsh.three\n' }, expecting(2))).toEqual([
      `src/compat.ts: 3 occurrence(s), the allowlist expects 2: 1 more. Rename the new one(s); raise the count in ${ALLOWLIST_FILE} only for an occurrence that must stay. Now in the file:`,
      '  src/compat.ts:1: "dsh" in "dsh.one"',
      '  src/compat.ts:2: "dsh" in "dsh.two"',
      '  src/compat.ts:3: "dsh" in "dsh.three"',
    ])
  })

  it('fails when the file loses an occurrence, and names the count to write', () => {
    expect(failuresOf({ [file]: 'dsh.one\ndsh.two\ndsh.three\n' }, expecting(5))).toEqual([
      `src/compat.ts: 3 occurrence(s), the allowlist expects 5: 2 fewer; lower its count to 3 in ${ALLOWLIST_FILE}.`,
    ])
  })

  it('fails when no occurrence is left', () => {
    expect(failuresOf({ [file]: 'clean\n' }, expecting(2))).toEqual([
      `src/compat.ts: 0 occurrence(s), the allowlist expects 2: none is left; delete its entry from ${ALLOWLIST_FILE}.`,
    ])
  })

  it('fails on an entry that expects no occurrence', () => {
    expect(failuresOf({ [file]: 'clean\n' }, expecting(0))).toEqual([
      `src/compat.ts: 0 occurrence(s), the allowlist expects 0: none is left; delete its entry from ${ALLOWLIST_FILE}.`,
    ])
  })

  it('fails when the file is not tracked', () => {
    expect(failuresOf({ 'src/other.ts': 'clean\n' }, expecting(2))).toEqual([
      `${ALLOWLIST_FILE}: count entry "src/compat.ts" names no tracked file; delete it.`,
    ])
  })

  it('counts the occurrences in the file\'s own path with those in its content', () => {
    const allowlist: RetiredNameAllowlist = {
      paths: [],
      counts: [{ file: 'src/dsh-compat.ts', count: 2, reason: 'keeps the file name an earlier build imports' }],
    }
    expect(failuresOf({ 'src/dsh-compat.ts': 'dsh\n' }, allowlist)).toEqual([])
  })

  it('fails on a duplicate entry and on an entry without a reason', () => {
    const allowlist: RetiredNameAllowlist = {
      paths: [],
      counts: [{ file, count: 1, reason: '' }, { file, count: 1, reason: 'reads the key an earlier build wrote' }],
    }
    expect(failuresOf({ [file]: 'dsh\n' }, allowlist)).toEqual([
      `${ALLOWLIST_FILE}: count entry "src/compat.ts" has no reason.`,
      `${ALLOWLIST_FILE}: count entry "src/compat.ts" is listed more than once; keep one.`,
    ])
  })
})

describe('the temporary exemption of the active Agent Notes', () => {
  const files = {
    '.agents/notes/README.md': 'the pre-rename `dsh.client` section\n',
    '.agents/notes/archived/feature/2026-01-01-dsh-history.md': 'dsh history\n',
    '.agents/notes/implemented/feature/2026-01-02-dsh-current.md': 'dsh and deepseek\n',
    '.agents/notes/implemented/feature/2026-01-03-renamed.md': 'clean\n',
    'src/a.ts': 'clean\n',
  }
  const archive = { path: '.agents/notes/archived/', reason: 'sealed archive' }
  const temporary = { path: '.agents/notes/', reason: 'rename in progress' }
  const remaining = [
    { file: '.agents/notes/README.md', count: 1, reason: 'documents the compatibility read' },
    { file: '.agents/notes/implemented/feature/2026-01-02-dsh-current.md', count: 3, reason: 'records the compatibility read' },
  ]

  it('passes while the block exempts the whole notes tree', () => {
    expect(inspectRetiredNames(repository(files), { paths: [archive, temporary], counts: [] })).toEqual({
      checkedFiles: 1,
      exemptFiles: 4,
      allowedOccurrences: 0,
      failures: [],
    })
  })

  it('holds the active notes to the rules once the block is deleted, and keeps the archive exempt', () => {
    expect(failuresOf(files, { paths: [archive], counts: [] })).toEqual([
      '.agents/notes/README.md:1: "dsh" in "the pre-rename `dsh.client` section"',
      '.agents/notes/implemented/feature/2026-01-02-dsh-current.md: "dsh" in the path',
      '.agents/notes/implemented/feature/2026-01-02-dsh-current.md:1: "dsh" in "dsh and deepseek"',
      '.agents/notes/implemented/feature/2026-01-02-dsh-current.md:1: "deepseek" in "dsh and deepseek"',
    ])
  })

  it('accepts per-file counts for what remains after the block is deleted', () => {
    expect(inspectRetiredNames(repository(files), { paths: [archive], counts: remaining })).toEqual({
      checkedFiles: 4,
      exemptFiles: 1,
      allowedOccurrences: 4,
      failures: [],
    })
  })

  it('rejects a per-file count that the block still shadows', () => {
    expect(failuresOf(files, { paths: [archive, temporary], counts: remaining })).toEqual(
      remaining.map(({ file }) =>
        `${ALLOWLIST_FILE}: count entry ${JSON.stringify(file)} is never checked: path entry ".agents/notes/" already exempts the file; delete one of the two.`),
    )
  })
})

describe('the gate as a program', () => {
  const tsxCli = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))
  const gateFile = 'scripts/verify-retired-names.ts'
  const gateSource = readFileSync(new URL('./verify-retired-names.ts', import.meta.url), 'utf8')
  const allowlistSource = `export const RETIRED_NAME_ALLOWLIST = { paths: [{ path: '${gateFile}', reason: 'the gate' }], counts: [] }\n`

  /**
   * Run a copy of the gate at the root of an ESM repository that holds
   * `files`, under an allowlist that exempts nothing but the copy.
   * @param files - content by repository-relative path.
   * @returns the exit status and both output streams.
   */
  function runGate(files: Files): { status: number | null; stdout: string; stderr: string } {
    const root = repository({
      ...files,
      'package.json': '{ "type": "module" }\n',
      [gateFile]: gateSource,
      'scripts/retired-names-allowlist.ts': allowlistSource,
    })
    const { status, stdout, stderr } = spawnSync(process.execPath, [tsxCli, gateFile], { cwd: root, encoding: 'utf8' })
    return { status, stdout, stderr }
  }

  it('exits 0 with the summary on standard output when the tree is clean', { timeout: 30_000 }, () => {
    expect(runGate({ 'src/a.ts': 'clean\n' })).toEqual({
      status: 0,
      stdout: 'verify-retired-names: 3 tracked file(s) checked, 1 exempt by path; 0 allowlisted occurrence(s) match their counts.\n',
      stderr: '',
    })
  })

  it('exits 1 with the failures on standard error when a retired name is back', { timeout: 30_000 }, () => {
    const { status, stdout, stderr } = runGate({ 'src/a.ts': 'dsh\n' })
    expect({ status, stdout }).toEqual({ status: 1, stdout: '' })
    expect(stderr.split('\n').slice(0, 2)).toEqual([
      'verify-retired-names: a retired name is back, or the allowlist no longer matches the tree:',
      '  src/a.ts:1: "dsh" in "dsh"',
    ])
  })
})

describe('renderRetiredNameReport', () => {
  it('summarizes a clean tree in one line', () => {
    expect(renderRetiredNameReport({ checkedFiles: 40, exemptFiles: 2, allowedOccurrences: 7, failures: [] }))
      .toBe('verify-retired-names: 40 tracked file(s) checked, 2 exempt by path; 7 allowlisted occurrence(s) match their counts.\n')
  })

  it('lists every failure, then where a legitimate occurrence and an ordinary word are recorded', () => {
    const text = renderRetiredNameReport({
      checkedFiles: 40,
      exemptFiles: 2,
      allowedOccurrences: 7,
      failures: ['src/a.ts:1: "dsh" in "dsh"', 'src/b.ts: "dsh" in the path'],
    })
    expect(text.split('\n').slice(0, 3)).toEqual([
      'verify-retired-names: a retired name is back, or the allowlist no longer matches the tree:',
      '  src/a.ts:1: "dsh" in "dsh"',
      '  src/b.ts: "dsh" in the path',
    ])
    expect(text).toContain(`gets an entry in ${ALLOWLIST_FILE}`)
    expect(text).toContain('ORDINARY_WORDS in scripts/verify-retired-names.ts')
    expect(text.endsWith('.\n')).toBe(true)
  })
})
