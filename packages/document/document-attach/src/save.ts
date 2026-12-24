/**
 * Host-side document save. Writes an uploaded document's bytes into a dedicated
 * attachments directory under the session's workspace, so the agent can process
 * it with its own tools (pdftotext, grep, unzip) instead of the whole document's
 * text flooding the model context.
 * @module
 */

import { Buffer } from 'node:buffer'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import type { DocumentSaveResult } from './types.ts'

/** Workspace-relative directory that holds attached documents. */
export const ATTACHMENTS_DIR = '.neo-attachments'

/** Hard cap on a single attachment (200 MiB), within the RPC body budget. */
export const MAX_ATTACHMENT_BYTES = 200 * 1024 * 1024

/** Thrown when an attachment cannot be saved (no workspace, too large, bad name). */
export class InvalidAttachmentError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InvalidAttachmentError'
  }
}

/** Everything outside this safe set becomes an underscore in a saved name. */
const SAFE_NAME_ALLOWED = /[^a-zA-Z0-9._-]/g

/** Longest saved name, extension included. */
const SAFE_NAME_MAX_CHARS = 200

/** The extension a name too long keeps: a dot and a few letters or digits at its very end. */
const KEPT_EXTENSION = /\.[A-Za-z0-9]{1,16}$/

/**
 * Split a safe basename into stem and extension so a uniqueness suffix lands
 * before the extension (`report.pdf` → `report-1.pdf`, not `report.pdf-1`). A
 * leading dot is impossible here (safeBaseName strips it), so `lastIndexOf('.')
 * greater than zero marks a real extension.
 * @param name - a safe basename from {@link safeBaseName}.
 * @returns the stem and the dot-prefixed extension (empty when there is none).
 */
function splitExtension(name: string): { base: string; ext: string } {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? { base: name.slice(0, dot), ext: name.slice(dot) } : { base: name, ext: '' }
}

/**
 * Reduce a supplied file name to a safe basename: strip any directory parts,
 * keep only `[A-Za-z0-9._-]` (so no separators or control characters survive),
 * drop leading dots (no hidden/`..` names), and bound the length. A name too
 * long is cut ahead of its extension, which the tools that open the file go by.
 * @param fileName - the client-supplied name.
 * @returns a safe basename, never empty.
 */
export function safeBaseName(fileName: string): string {
  // Strip directory parts for BOTH separators regardless of host platform: a
  // client-supplied name may use Windows `\` even when the host is POSIX, where
  // node:path's basename would not treat it as a separator. Dropping everything
  // up to the last separator always yields a string (no undefined branch).
  const stripped = fileName.replace(/^.*[/\\]/, '')
  const base = stripped.replace(SAFE_NAME_ALLOWED, '_').replace(/^\.+/, '')
  if (base.length <= SAFE_NAME_MAX_CHARS) return base === '' ? 'attachment' : base
  const extension = KEPT_EXTENSION.exec(base)?.[0] ?? ''
  return `${base.slice(0, SAFE_NAME_MAX_CHARS - extension.length)}${extension}`
}

/**
 * Save an uploaded document under `<workspaceRoot>/.neo-attachments/`.
 * @param workspaceRoot - absolute workspace root (the session cwd).
 * @param fileName - original file name (basename used).
 * @param dataBase64 - the file bytes, base64-encoded.
 * @returns the relative and absolute paths and byte length.
 * @throws {InvalidAttachmentError} on missing workspace, oversize, or path escape.
 */
export async function saveAttachment(
  workspaceRoot: string,
  fileName: string,
  dataBase64: string,
): Promise<DocumentSaveResult> {
  if (workspaceRoot.trim() === '') {
    throw new InvalidAttachmentError('no workspace is open for this session')
  }
  const bytes = Buffer.from(dataBase64, 'base64')
  if (bytes.length === 0) throw new InvalidAttachmentError('attachment is empty')
  if (bytes.length > MAX_ATTACHMENT_BYTES) {
    throw new InvalidAttachmentError(`attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes`)
  }
  const name = safeBaseName(fileName)
  const dir = resolve(join(workspaceRoot, ATTACHMENTS_DIR))
  await mkdir(dir, { recursive: true })
  // Write under a name that is not already taken so a second upload of the same
  // name never silently overwrites the first (`report.pdf`, then `report-1.pdf`,
  // …), with the suffix before the extension. The `wx` flag makes each attempt
  // atomic and never follows a symlink: it both avoids a check-then-write race
  // and refuses to write through a planted dangling symlink out of the dir.
  const { base, ext } = splitExtension(name)
  for (let attempt = 0; ; attempt++) {
    const candidate = attempt === 0 ? name : `${base}-${attempt}${ext}`
    const absolutePath = resolve(join(dir, candidate))
    // Defense-in-depth: the target must stay inside the attachments directory. Unreachable today:
    // safeBaseName keeps only [A-Za-z0-9._-] without leading dots and the suffix adds only [-0-9].
    /* v8 ignore next 3 -- guard kept against a future safeBaseName change (see above). */
    if (absolutePath !== dir && !absolutePath.startsWith(dir + sep)) {
      throw new InvalidAttachmentError('attachment path escapes the workspace')
    }
    try {
      await writeFile(absolutePath, bytes, { flag: 'wx' })
      return { relativePath: `${ATTACHMENTS_DIR}/${candidate}`, absolutePath, bytes: bytes.length }
    } catch (error: unknown) {
      // A non-EEXIST error (permissions, disk) is a real write failure, not a
      // name clash, so propagate it. Not portably reproducible in a unit test.
      /* v8 ignore next */
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
  }
}
