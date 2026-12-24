/**
 * Host-side save tests (Node): write real files into a temp workspace and check
 * the paths, sanitization, and guard rails.
 */

import { Buffer } from 'node:buffer'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ATTACHMENTS_DIR, InvalidAttachmentError, MAX_ATTACHMENT_BYTES, safeBaseName, saveAttachment } from '../src/save.ts'

let workspace: string
beforeEach(() => { workspace = mkdtempSync(join(tmpdir(), 'neo-attach-')) })
afterEach(() => { rmSync(workspace, { recursive: true, force: true }) })

const b64 = (text: string): string => Buffer.from(text).toString('base64')

describe('safeBaseName', () => {
  it('keeps a normal name and its extension', () => {
    expect(safeBaseName('report.pdf')).toBe('report.pdf')
    expect(safeBaseName('scan-results_v2.xlsx')).toBe('scan-results_v2.xlsx')
  })

  it('strips directory parts and traversal', () => {
    expect(safeBaseName('../../etc/passwd')).toBe('passwd')
    expect(safeBaseName('/abs/loot.txt')).toBe('loot.txt')
    expect(safeBaseName('a\\b\\c.docx')).toBe('c.docx')
  })

  it('drops leading dots and replaces unsafe characters', () => {
    expect(safeBaseName('...hidden')).toBe('hidden')
    expect(safeBaseName('weird name!@#.pdf')).toBe('weird_name___.pdf')
  })

  it('cuts a name too long ahead of its extension', () => {
    const long = safeBaseName(`${'a'.repeat(300)}.mp4`)
    expect(long).toHaveLength(200)
    expect(long.endsWith('a.mp4')).toBe(true)
    // Exactly at the bound nothing is cut; without an extension the head is kept.
    expect(safeBaseName(`${'b'.repeat(196)}.mkv`)).toBe(`${'b'.repeat(196)}.mkv`)
    expect(safeBaseName('c'.repeat(300))).toBe('c'.repeat(200))
    // What follows the last dot is an extension only when it is short and plain.
    expect(safeBaseName(`${'d'.repeat(250)}.not_an_extension_at_all`)).toBe('d'.repeat(200))
  })

  it('never returns empty', () => {
    expect(safeBaseName('')).toBe('attachment')
    expect(safeBaseName('///')).toBe('attachment')
  })
})

describe('saveAttachment', () => {
  it('writes the bytes into the workspace attachments dir and reports paths', async () => {
    const result = await saveAttachment(workspace, 'report.pdf', b64('%PDF-1.4 fake'))
    expect(result.relativePath).toBe(`${ATTACHMENTS_DIR}/report.pdf`)
    expect(result.bytes).toBe(Buffer.from('%PDF-1.4 fake').length)
    expect(readFileSync(join(workspace, result.relativePath), 'utf8')).toBe('%PDF-1.4 fake')
  })

  it('gives a colliding name a numbered suffix instead of overwriting the first', async () => {
    const first = await saveAttachment(workspace, 'report.pdf', b64('ONE'))
    const second = await saveAttachment(workspace, 'report.pdf', b64('TWO'))
    const third = await saveAttachment(workspace, 'report.pdf', b64('THREE'))
    expect(first.relativePath).toBe(`${ATTACHMENTS_DIR}/report.pdf`)
    // The suffix lands before the extension, and both files survive.
    expect(second.relativePath).toBe(`${ATTACHMENTS_DIR}/report-1.pdf`)
    expect(third.relativePath).toBe(`${ATTACHMENTS_DIR}/report-2.pdf`)
    expect(readFileSync(join(workspace, first.relativePath), 'utf8')).toBe('ONE')
    expect(readFileSync(join(workspace, second.relativePath), 'utf8')).toBe('TWO')
    expect(readFileSync(join(workspace, third.relativePath), 'utf8')).toBe('THREE')
  })

  it('suffixes an extensionless colliding name at the end', async () => {
    const first = await saveAttachment(workspace, 'Makefile', b64('a'))
    const second = await saveAttachment(workspace, 'Makefile', b64('b'))
    expect(first.relativePath).toBe(`${ATTACHMENTS_DIR}/Makefile`)
    expect(second.relativePath).toBe(`${ATTACHMENTS_DIR}/Makefile-1`)
  })

  it('sanitizes a traversal file name into the attachments dir', async () => {
    const result = await saveAttachment(workspace, '../../escape.txt', b64('x'))
    expect(result.relativePath).toBe(`${ATTACHMENTS_DIR}/escape.txt`)
    expect(readFileSync(join(workspace, ATTACHMENTS_DIR, 'escape.txt'), 'utf8')).toBe('x')
  })

  it('rejects a missing workspace', async () => {
    await expect(saveAttachment('', 'a.txt', b64('x'))).rejects.toThrow(InvalidAttachmentError)
  })

  it('rejects an empty attachment', async () => {
    await expect(saveAttachment(workspace, 'a.txt', '')).rejects.toThrow(InvalidAttachmentError)
  })

  it('rejects an attachment one byte over the 200 MiB cap and writes nothing', async () => {
    // 4 base64 characters decode to 3 bytes, so this is exactly MAX + 1 bytes of
    // zeros. The cap is checked after decoding, so this case briefly holds about
    // 500 MB (the ~280 MB string plus the ~200 MB decoded buffer).
    const overCap = 'A'.repeat(Math.ceil((MAX_ATTACHMENT_BYTES + 1) / 3) * 4)

    const error: unknown = await saveAttachment(workspace, 'big.bin', overCap).then(() => undefined, (rejection: unknown) => rejection)
    expect(error).toBeInstanceOf(InvalidAttachmentError)
    expect((error as Error).message).toBe('attachment exceeds 209715200 bytes')
    expect(existsSync(join(workspace, ATTACHMENTS_DIR))).toBe(false)
  })
})
