/**
 * The file a stretch of sound is kept in while it is transcribed. The
 * recognizer reads a file and not a pipe, so the sound ffmpeg decodes passes
 * through here on its way to it.
 *
 * The harness writes the file itself instead of having ffmpeg write it. A
 * temporary directory is a place the model's own shell can write to, confined
 * or not, and a program told to write to a path there follows a link put in
 * that path's place to any file of the user. So the file is created under a
 * name nobody can guess, creating it fails when anything is already there, and
 * the sound is written through the handle it was created with: whatever is done
 * to the name afterwards, the sound goes into the file that was made.
 *
 * The recognizer opens the name. A shell that can write to the temporary
 * directory can still put another file or a pipe under it, or other bytes in
 * the file, before the recognizer reads it: the recognizer then reads what the
 * shell chose. No write comes of that, and it is what ffprobe and ffmpeg do by
 * design with every file the model names, with far larger parsers. Whether the
 * shell can reach the directory depends on its confinement: bwrap gives it a
 * `/tmp` of its own, Landlock grants it the host's `/tmp`, Seatbelt the
 * host's temporary directory. A harness run with its temporary directory
 * outside `/tmp` and outside every workspace closes it on Linux.
 *
 * The file is made where the harness runs, which is where the local subprocess
 * provider, the only one there is, runs the programs.
 * @module @neo/tool-fs/src/audio-scratch
 */

import { randomUUID } from 'node:crypto'
import { open, rm } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

/** Samples per second of the sound the recognizer takes. */
export const SPEECH_SAMPLE_RATE = 16_000

/** Bytes a second of that sound takes: one channel of 16-bit samples. */
const SOUND_BYTES_PER_SECOND = SPEECH_SAMPLE_RATE * 2

/** Bytes of the header a WAV file of plain samples starts with. */
const WAV_HEADER_BYTES = 44

/**
 * The error of a scratch file the host would not keep; the host's own error is its cause.
 * @param tool - the tool the sound is kept for, which the error names.
 * @param cause - what the host said.
 * @returns the error to throw.
 */
function scratchError(tool: string, cause: unknown): Error {
  return new Error(`${tool} could not keep the sound to transcribe in a scratch file`, { cause })
}

/**
 * The header of a WAV file holding `soundBytes` of 16 kHz mono 16-bit samples.
 * @param soundBytes - the bytes of sound that follow it.
 * @returns the 44 bytes the file starts with.
 */
function wavHeader(soundBytes: number): Buffer {
  const header = Buffer.alloc(WAV_HEADER_BYTES)
  header.write('RIFF', 0, 'latin1')
  header.writeUInt32LE(WAV_HEADER_BYTES - 8 + soundBytes, 4)
  header.write('WAVEfmt ', 8, 'latin1')
  // The format chunk: 16 bytes of it, plain samples, one channel.
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(SPEECH_SAMPLE_RATE, 24)
  header.writeUInt32LE(SOUND_BYTES_PER_SECOND, 28)
  // Two bytes per sample, sixteen bits each.
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'latin1')
  header.writeUInt32LE(soundBytes, 40)
  return header
}

/**
 * Write all of `bytes` at `position`. A host may take fewer bytes than it is
 * handed without failing, as a disk about to run out of room does.
 * @param file - the open file.
 * @param bytes - what to write.
 * @param position - where in the file its first byte goes.
 */
async function writeAll(file: FileHandle, bytes: Uint8Array, position: number): Promise<void> {
  let written = 0
  while (written < bytes.byteLength) {
    const { bytesWritten } = await file.write(bytes, written, bytes.byteLength - written, position + written)
    // A host that takes nothing and fails nothing would be asked for ever.
    if (bytesWritten === 0) throw new Error('the host took none of the bytes it was handed')
    written += bytesWritten
  }
}

/** A WAV file of 16 kHz mono sound in the host's temporary directory, written as the sound arrives. */
export class SpeechScratch {
  /** Where the file is, for the program that reads it. */
  readonly path: string

  private readonly file: FileHandle

  /** Most bytes of sound the file may come to hold. */
  private readonly limitBytes: number

  /** Bytes of sound kept so far. */
  private soundBytes = 0

  /** The tool the sound is kept for, named by the error of a host that refuses the file. */
  private readonly tool: string

  /** What went wrong keeping the sound, once something did. */
  private refused: Error | undefined

  private constructor(path: string, file: FileHandle, limitBytes: number, tool: string) {
    this.path = path
    this.file = file
    this.limitBytes = limitBytes
    this.tool = tool
  }

  /**
   * Make the file, empty.
   * @param maxSeconds - the most sound it may come to hold.
   * @param tool - the tool the sound is kept for: `read_audio`, or `read_video` for the sound of a range it samples.
   * @returns the file, open for the sound.
   */
  static async open(maxSeconds: number, tool: string): Promise<SpeechScratch> {
    // Resolved here: the program that reads the file runs in another directory than the harness.
    const path = join(resolve(tmpdir()), `neo-read-audio-${randomUUID()}.wav`)
    try {
      // `wx` makes the file and fails when the name is taken, by a link too. The mode keeps other users out; Windows
      // has no such mode, and there the user's own temporary directory does.
      return new SpeechScratch(path, await open(path, 'wx', 0o600), Math.ceil(maxSeconds * SOUND_BYTES_PER_SECOND), tool)
    } catch (error: unknown) {
      throw scratchError(tool, error)
    }
  }

  /** What went wrong keeping the sound; undefined while nothing has. */
  get failure(): Error | undefined {
    return this.refused
  }

  /**
   * Keep a piece of sound: the sink of the program that decodes it.
   * @param chunk - samples as they arrive, in any split.
   * @returns false once the file is full or the host refused a write, which stops the program.
   */
  readonly take = async (chunk: Uint8Array): Promise<boolean> => {
    if (this.soundBytes + chunk.byteLength > this.limitBytes) return false
    try {
      await writeAll(this.file, chunk, WAV_HEADER_BYTES + this.soundBytes)
    } catch (error: unknown) {
      this.refused = scratchError(this.tool, error)
      return false
    }
    this.soundBytes += chunk.byteLength
    return true
  }

  /**
   * Complete the file once all the sound is in it, so that a program can read it.
   * @returns the seconds of sound it holds.
   */
  async finish(): Promise<number> {
    try {
      await writeAll(this.file, wavHeader(this.soundBytes), 0)
      await this.file.close()
    } catch (error: unknown) {
      throw scratchError(this.tool, error)
    }
    return this.soundBytes / SOUND_BYTES_PER_SECOND
  }

  /** Remove the file, complete or not. The read it served is over and its outcome stands, so this never throws. */
  async remove(): Promise<void> {
    try {
      // Closing a file already closed does nothing. An open one cannot be removed on every host.
      await this.file.close()
    } catch {
      // A file that would not close is removed all the same: the sound is what must not stay.
    }
    try {
      await rm(this.path, { force: true })
    } catch {
      // What could not be removed stays in the host's temporary directory until the host clears it.
    }
  }
}
