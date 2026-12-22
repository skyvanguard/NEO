import { describe, expect, it } from 'vitest'
import { documentKind, fileExtension } from '../src/client/document-classify.ts'

/** A browser File with the given name and optional MIME type. */
function file(name: string, type = ''): File {
  return new File([Uint8Array.of(0)], name, { type })
}

describe('documentKind media acceptance (VIDEO-C)', () => {
  it('classifies video and audio as workspace data files', () => {
    for (const name of ['clip.mp4', 'cap.mkv', 'rec.mov', 'stream.webm', 'old.avi', 'phone.3gp']) {
      expect(documentKind(file(name, 'video/mp4'))).toBe('data')
    }
    for (const name of ['voice.mp3', 'take.wav', 'lossless.flac', 'note.m4a', 'call.opus']) {
      expect(documentKind(file(name, 'audio/mpeg'))).toBe('data')
    }
  })

  it('keeps .ts as TypeScript text, never MPEG-TS video', () => {
    expect(documentKind(file('adapter.ts'))).toBe('text')
    expect(fileExtension('adapter.ts')).toBe('ts')
  })

  it('still rejects an unknown binary and still accepts existing data types', () => {
    expect(documentKind(file('mystery.zzz', 'application/octet-stream'))).toBeNull()
    expect(documentKind(file('dump.pcapng'))).toBe('data')
  })
})
