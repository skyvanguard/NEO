/**
 * Scope-addressed conversation send, cancel, and history orchestration.
 *
 * Scope addressing rides the cordis Service tracker: property access through
 * `ctx.conversation` rebinds `this.ctx` to the caller's context, so methods
 * read the session tag with `scopeOf`. Mutable state must remain reachable
 * through one property read; assignment through the tracker proxy and `#`
 * private fields bypass that rebinding.
 */
import { Service } from '@neo/cordis'
import type { Context } from '@neo/cordis'
// Type-only imports: a plugin-to-plugin value import is a bundle purity
// error, so scope resolution goes through the sessions service (scopeOf
// method) instead of the standalone helper.
import type { ISessions, SessionFace, SessionId } from '@neo/client-runtime/client'
import type { FileAttachmentRef, ImageAttachmentRef, ImageMediaType } from '@neo/attachment'
import type { ComposerAttachment } from './contract/slots.ts'
import type { QueueAction, QueueItemId } from './contract/queue.ts'
import type { ComposerBlocks } from './input/blocks.ts'
import type { DraftAttachmentId, SessionInputResolver } from './input/contract.ts'
import type { InputSubmitMode } from './contract/composer-submission.ts'
import { documentKind, fileExtension, mediaKind, UnsupportedDocumentTypeError } from './document-classify.ts'
import type { MediaKind } from './document-classify.ts'

/**
 * The outward conversation face (`ctx.conversation`): the scope-addressed
 * verbs and the input registry other plugins may reach — and exactly what a
 * test fake must supply.
 */
export interface IConversation {
  /** The per-session input machine registry (SessionInputResolver face). */
  readonly input: SessionInputResolver
  /**
   * The per-session composer-block registry: how a plugin the composer
   * cannot import makes a session's input inert with its own reason.
   */
  readonly blocks: ComposerBlocks
  /**
   * Send a prompt into the caller scope's session (queued turn).
   * @param text - prompt text, sent verbatim as one text block.
   * @returns completion; business failures reject (and land in promptError).
   */
  send(text: string): Promise<void>
  /**
   * Apply one edit, remove, or strict steer operation to a pending queue occurrence.
   * @param itemId - agent-owned inbox occurrence identity.
   * @param action - requested queue operation.
   * @returns completion; converged strict-steer races resolve, while other failures reject.
   */
  updateQueue(itemId: QueueItemId, action: QueueAction): Promise<void>
  /**
   * Cancel the scoped session's in-flight turn while preserving its pending Queue.
   * @returns completion; failures reject as in send.
   */
  cancel(): Promise<void>
  /**
   * Pull one older history page for the scoped session.
   * @returns completion of the page pull.
   */
  loadOlder(): Promise<void>
}

/**
 * What the note about a saved attachment tells the model to do with it. The
 * browser does not know which tools the agent has, so a tool is named as one
 * the model may have, next to a program that works without it.
 */
const ATTACHMENT_GUIDANCE: Readonly<Record<MediaKind | 'file', string>> = {
  file: 'read or process it with the appropriate tool as needed '
    + '(e.g. `pdftotext`, `tshark -r` for a capture, `openssl` for a cert, `grep`, `unzip`).',
  video: 'watch it with `read_video` (frames) and hear it with `read_audio` (transcript) if you have those tools, '
    + 'or process it with `ffmpeg` and `ffprobe`.',
  audio: 'hear it with `read_audio` (transcript) if you have that tool, or process it with `ffmpeg` and `ffprobe`.',
}

/**
 * Classify an attached file as an image (vision path) or a document (extracted
 * host-side to text on send).
 * @throws {UnsupportedDocumentTypeError} when it is neither.
 */
function classifyAttachment(file: File): 'image' | 'document' {
  try {
    imageMediaType(file.type)
    return 'image'
  } catch {
    // Not a supported raster image — fall through to document classification.
  }
  if (documentKind(file) !== null) return 'document'
  throw new UnsupportedDocumentTypeError(file.type, file.name)
}

/**
 * A small Matrix-green document tile as an inline SVG data URL, so a document
 * draft renders through the same image rail as a picture with no rail changes.
 * @param ext - the file extension, badged on the tile.
 * @returns a `data:image/svg+xml` URL.
 */
function documentPreviewDataUrl(ext: string): string {
  const label = (ext || 'DOC').slice(0, 4).toUpperCase()
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">'
    + '<rect width="96" height="96" rx="10" fill="#0b120d"/>'
    + '<path d="M28 18h28l12 12v48a4 4 0 0 1-4 4H28a4 4 0 0 1-4-4V22a4 4 0 0 1 4-4z" fill="#0f1a12" stroke="#00c060" stroke-width="2"/>'
    + '<path d="M56 18v12h12" fill="none" stroke="#00c060" stroke-width="2"/>'
    + `<text x="48" y="64" font-family="monospace" font-size="15" font-weight="bold" fill="#00ff88" text-anchor="middle">${label}</text>`
    + '</svg>'
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`
}

/** Create one browser-only draft descriptor; only its id enters input state. */
function browserDraftAttachment(file: File): ComposerAttachment {
  const id = crypto.randomUUID() as DraftAttachmentId
  if (classifyAttachment(file) === 'image') {
    return { kind: 'image', id, previewUrl: URL.createObjectURL(file), file }
  }
  const kind = documentKind(file)
  return {
    kind: 'document',
    id,
    previewUrl: documentPreviewDataUrl(fileExtension(file.name)),
    file,
    ...(kind !== null ? { documentKind: kind } : {}),
  }
}

interface ImageUrlEntry {
  readonly sessionId: SessionId
  readonly generation: number
  readonly pending: Promise<string>
}

/** Unsupported browser-declared image type, localized by the UI boundary. */
export class UnsupportedImageMediaTypeError extends Error {
  /** Browser-declared MIME value, possibly empty. */
  readonly mediaType: string

  /** @param mediaType - Browser-declared MIME value, possibly empty. */
  constructor(mediaType: string) {
    super(`unsupported image media type: ${mediaType || '(empty)'}`)
    this.name = 'UnsupportedImageMediaTypeError'
    this.mediaType = mediaType
  }
}

/** Where a saved document landed, as the host `documentAttach` Remote returns it. */
export interface SavedDocument {
  readonly relativePath: string
  readonly absolutePath: string
  readonly bytes: number
}

/**
 * Upload a document's bytes to the host, which saves it into the session
 * workspace and resolves its path. Built by the plugin apply from the
 * root-context Remote proxy, so the send path never reads `ctx.remote` from a
 * scope-addressed context (where the namespace does not resolve). Rejects on
 * carrier failure.
 */
export type DocumentSaver =
  (fileName: string, dataBase64: string, workspaceRoot: string) => Promise<SavedDocument>

/** Scope-addressed conversation service (root singleton, provided as `conversation`). */
export class ConversationController extends Service implements IConversation {
  /** The per-session input machine registry (SessionInputResolver face). */
  readonly input: SessionInputResolver
  /** The per-session composer-block registry. */
  readonly blocks: ComposerBlocks
  /** Host-backed document saver (bound to the root Remote proxy in apply). */
  private readonly saveDocument: DocumentSaver
  private readonly draftAttachments = new Map<DraftAttachmentId, ComposerAttachment>()
  private readonly imageUrls = new Map<string, ImageUrlEntry>()
  private readonly imageGenerations = new Map<SessionId, number>()
  private readonly createdImageUrls = new Set<string>()
  private disposed = false

  /**
   * @param ctx - owning root context (the plugin apply context; the service
   * registers itself and follows that fiber's lifetime).
   * @param config - carries the SessionInputResolver and composer-block registry
   * constructed by the plugin apply (the same instances the slot inject
   * factories close over).
   */
  constructor(
    ctx: Context,
    config: { input: SessionInputResolver; blocks: ComposerBlocks; saveDocument: DocumentSaver },
  ) {
    super(ctx, 'conversation')
    this.input = config.input
    this.blocks = config.blocks
    this.saveDocument = config.saveDocument
    ctx.effect(() => () => {
      this.disposed = true
      for (const url of this.createdImageUrls) revokePreview(url)
      this.createdImageUrls.clear()
      this.draftAttachments.clear()
      this.imageUrls.clear()
      this.imageGenerations.clear()
    }, 'conversation attachment URL cache')
  }

  /**
   * Send a prompt into the scoped session. Business failures also land in the
   * session snapshot's promptError (object-layer state); the rejection here
   * exists for caller choreography (the composer restores the draft on it).
   * @param text - prompt text, sent verbatim as one text block.
   */
  async send(text: string): Promise<void> {
    const session = this.scopedSession('send')
    const result = await session.prompt([{ type: 'text', text }], 'queue')
    if (!result.ok) throw new Error(`conversation.send failed: ${result.error.code}: ${result.error.message}`)
  }

  /**
   * Submit ordered draft images with text through one host admission.
   * @param session - target session.
   * @param text - serialized prompt text.
   * @param imageIds - ordered draft-local attachment ids.
   * @param mode - queue or steer delivery selected by composer policy.
   */
  async sendSession(
    session: SessionFace,
    text: string,
    imageIds: readonly DraftAttachmentId[],
    mode: InputSubmitMode,
  ): Promise<void> {
    const attachments = this.draftImages(imageIds)
    if (attachments.length !== imageIds.length) {
      throw new Error('conversation.sendSession: one or more draft images are no longer available')
    }
    const workspaceRoot = this.requireSessions().list.getSnapshot().byId[session.sessionId]?.cwd ?? ''
    const uploaded = await this.serializeAttachments(attachments, workspaceRoot)
    const content = [...uploaded, ...(text === '' ? [] : [{ type: 'text' as const, text }])]
    const result = await session.prompt(content, mode)
    if (!result.ok) throw new Error(`conversation.send failed: ${result.error.code}: ${result.error.message}`)
    this.releaseDraftImages(attachments)
  }

  /**
   * Create runtime-only draft images and their object URLs.
   * @param files - browser files to register after MIME validation.
   * @returns ordered draft descriptors.
   */
  createDraftImages(files: readonly File[]): readonly ComposerAttachment[] {
    for (const file of files) classifyAttachment(file)
    return files.map((file) => {
      const attachment = browserDraftAttachment(file)
      this.draftAttachments.set(attachment.id, attachment)
      this.createdImageUrls.add(attachment.previewUrl)
      return attachment
    })
  }

  /**
   * Resolve ordered input-state ids to runtime-owned draft images.
   * @param ids - draft attachment ids.
   * @returns descriptors that remain live, in requested order.
   */
  draftImages(ids: readonly DraftAttachmentId[]): readonly ComposerAttachment[] {
    const attachments: ComposerAttachment[] = []
    for (const id of ids) {
      const attachment = this.draftAttachments.get(id)
      if (attachment !== undefined) attachments.push(attachment)
    }
    return attachments
  }

  /**
   * Release one browser-owned draft image and preview URL.
   * @param id - draft attachment id.
   */
  releaseDraftImage(id: DraftAttachmentId): void {
    const attachment = this.draftAttachments.get(id)
    if (attachment === undefined) return
    this.draftAttachments.delete(id)
    this.createdImageUrls.delete(attachment.previewUrl)
    revokePreview(attachment.previewUrl)
  }

  /**
   * Release a set of browser-owned draft images.
   * @param attachments - descriptors to release.
   */
  releaseDraftImages(attachments: readonly ComposerAttachment[]): void {
    for (const attachment of attachments) this.releaseDraftImage(attachment.id)
  }

  /**
   * Resolve and cache one session-authorized historical image URL.
   * @param sessionId - owning session authorization scope.
   * @param attachment - durable image reference.
   * @returns browser URL valid until its rendered session is released.
   */
  resolveImage(sessionId: SessionId, attachment: ImageAttachmentRef): Promise<string> {
    if (this.disposed) return Promise.reject(new Error('conversation.resolveImage: service is disposed'))
    const key = `${sessionId}:${attachment.attachmentId}`
    const cached = this.imageUrls.get(key)
    if (cached !== undefined) return cached.pending
    const generation = this.imageGenerations.get(sessionId) ?? 0
    const session = this.requireSessions().binding(sessionId)?.session
    if (session === undefined) {
      return Promise.reject(new Error(`conversation.resolveImage: unknown session "${sessionId}"`))
    }
    const pending = session.readAttachment(attachment.attachmentId)
      .then((result) => {
        if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
        if (this.disposed) throw new Error('conversation.resolveImage: service was disposed before loading completed')
        if ((this.imageGenerations.get(sessionId) ?? 0) !== generation) {
          throw new Error('historical image scope was released before loading completed')
        }
        if (typeof URL.createObjectURL !== 'function') {
          return `data:${result.value.attachment.mediaType};base64,${bytesToBase64(result.value.data)}`
        }
        const bytes = Uint8Array.from(result.value.data)
        const url = URL.createObjectURL(new Blob([bytes.buffer], { type: result.value.attachment.mediaType }))
        this.createdImageUrls.add(url)
        return url
      })
      .catch((error: unknown) => {
        if (this.imageUrls.get(key)?.generation === generation) this.imageUrls.delete(key)
        throw error
      })
    this.imageUrls.set(key, { sessionId, generation, pending })
    return pending
  }

  /**
   * Resolve and cache one session-authorized downloadable file into a blob URL.
   * Shares the historical-blob cache and release lifecycle with images (the key
   * is namespaced so a file and an image with identical bytes never collide).
   * @param sessionId - owning session authorization scope.
   * @param attachment - durable file reference.
   * @returns browser URL valid until its rendered session is released.
   */
  resolveFile(sessionId: SessionId, attachment: FileAttachmentRef): Promise<string> {
    if (this.disposed) return Promise.reject(new Error('conversation.resolveFile: service is disposed'))
    const key = `${sessionId}:file:${attachment.attachmentId}`
    const cached = this.imageUrls.get(key)
    if (cached !== undefined) return cached.pending
    const generation = this.imageGenerations.get(sessionId) ?? 0
    const session = this.requireSessions().binding(sessionId)?.session
    if (session === undefined) {
      return Promise.reject(new Error(`conversation.resolveFile: unknown session "${sessionId}"`))
    }
    const pending = session.readFileAttachment(attachment.attachmentId)
      .then((result) => {
        if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`)
        if (this.disposed) throw new Error('conversation.resolveFile: service was disposed before loading completed')
        if ((this.imageGenerations.get(sessionId) ?? 0) !== generation) {
          throw new Error('historical file scope was released before loading completed')
        }
        if (typeof URL.createObjectURL !== 'function') {
          return `data:${result.value.attachment.mediaType};base64,${bytesToBase64(result.value.data)}`
        }
        const bytes = Uint8Array.from(result.value.data)
        const url = URL.createObjectURL(new Blob([bytes.buffer], { type: result.value.attachment.mediaType }))
        this.createdImageUrls.add(url)
        return url
      })
      .catch((error: unknown) => {
        if (this.imageUrls.get(key)?.generation === generation) this.imageUrls.delete(key)
        throw error
      })
    this.imageUrls.set(key, { sessionId, generation, pending })
    return pending
  }

  /**
   * Release every historical image URL owned by one rendered session.
   * @param sessionId - rendered session scope.
   */
  releaseSessionImages(sessionId: SessionId): void {
    this.imageGenerations.set(sessionId, (this.imageGenerations.get(sessionId) ?? 0) + 1)
    for (const [key, entry] of this.imageUrls) {
      if (entry.sessionId !== sessionId) continue
      this.imageUrls.delete(key)
      void entry.pending.then((url) => {
        if (!this.createdImageUrls.delete(url)) return
        revokePreview(url)
      }, () => {
        // A failed or invalidated load owns no object URL.
      })
    }
  }

  /** Apply one operation to a pending queue occurrence. */
  async updateQueue(itemId: QueueItemId, action: QueueAction): Promise<void> {
    const session = this.scopedSession('updateQueue')
    const result = await session.updateQueue(itemId, action)
    if (!result.ok) {
      if (
        action.kind === 'steer'
        && (result.error.code === 'steer-unavailable' || result.error.code === 'queue-item-not-found')
      ) return
      throw new Error(`conversation.updateQueue failed: ${result.error.code}: ${result.error.message}`)
    }
  }

  /** Cancel the scoped session's in-flight turn while preserving Queue (failures land in promptError and reject, as in send). */
  async cancel(): Promise<void> {
    const session = this.scopedSession('cancel')
    const result = await session.cancel()
    if (!result.ok) throw new Error(`conversation.cancel failed: ${result.error.code}: ${result.error.message}`)
  }

  /** Pull one older history page for the scoped Session. */
  async loadOlder(): Promise<void> {
    await this.scopedSession('loadOlder').loadOlder()
  }

  /** Resolve the caller scope's session face or throw on root contexts. */
  private scopedSession(op: string): SessionFace {
    const id = this.scopeId(op)
    const binding = this.requireSessions().binding(id)
    if (binding === undefined) throw new Error(`conversation.${op}: session "${id}" resolved no binding`)
    return binding.session
  }

  /** Read the caller's session scope tag via the sessions service; root contexts fail loud. */
  private scopeId(op: string): SessionId {
    const id = this.requireSessions().scopeOf(this.ctx)
    if (id === undefined) {
      throw new Error(`conversation.${op} requires a session scope — address one via ctx.sessions.scope(id).conversation`)
    }
    return id
  }

  private requireSessions(): ISessions {
    // Strict ctx.get, not the injection proxy: the scope-addressed pattern
    // reads the service off whatever context the tracker rebound.
    const sessions = this.ctx.get('sessions')
    if (sessions === undefined) throw new Error('conversation: sessions service unavailable')
    return sessions
  }

  /** Convert browser files to canonical base64 prompt parts. */
  private async serializeAttachments(
    attachments: readonly ComposerAttachment[],
    workspaceRoot: string,
  ): Promise<Parameters<SessionFace['prompt']>[0]> {
    const parts: Parameters<SessionFace['prompt']>[0][number][] = []
    for (const attachment of attachments) {
      const file = attachment.file
      if (attachment.kind === 'image') {
        parts.push({
          type: 'image',
          mediaType: imageMediaType(file.type),
          data: bytesToBase64(new Uint8Array(await file.arrayBuffer())),
          ...(file.name === '' ? {} : { name: file.name }),
        })
        continue
      }
      parts.push(await this.serializeDocument(file, workspaceRoot))
    }
    return parts
  }

  /**
   * Save one document host-side (Typert Remote `documentAttach.save`) into the
   * session workspace and return a short text reference — NOT the document's
   * contents. The agent reads or processes the file on demand with its own
   * tools, so a large document never floods the model context.
   * @param file - the attached document.
   * @param workspaceRoot - the session's workspace root (save target).
   * @returns one text part pointing the agent at the saved file.
   */
  private async serializeDocument(
    file: File,
    workspaceRoot: string,
  ): Promise<Parameters<SessionFace['prompt']>[0][number]> {
    const dataBase64 = bytesToBase64(new Uint8Array(await file.arrayBuffer()))
    const saved = await this.saveDocument(file.name, dataBase64, workspaceRoot)
    const kb = Math.max(1, Math.round(saved.bytes / 1024))
    const media = mediaKind(file.name)
    const text = `[Attached ${media ?? 'file'} "${file.name}" (${kb} KB) saved in the workspace at \`${saved.relativePath}\`. `
      + `It is NOT loaded into context — ${ATTACHMENT_GUIDANCE[media ?? 'file']}]`
    return { type: 'text', text }
  }
}

function imageMediaType(value: string): ImageMediaType {
  switch (value) {
    case 'image/png':
    case 'image/jpeg':
    case 'image/webp':
    case 'image/gif':
      return value
    default:
      throw new UnsupportedImageMediaTypeError(value)
  }
}

function bytesToBase64(data: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < data.length; offset += chunk) {
    binary += String.fromCharCode(...data.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

function revokePreview(url: string): void {
  if (url.startsWith('blob:')) URL.revokeObjectURL(url)
}
