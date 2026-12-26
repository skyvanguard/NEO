/**
 * The scratch file a transcription keeps a stretch of sound in, over the real
 * filesystem: what it holds once complete, how much it takes, that it is made
 * only where nothing is, and that a host that refuses it is reported instead
 * of followed. A host that writes or closes a file in an unusual way is played
 * by changing the file as it is opened.
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { SPEECH_SAMPLE_RATE, SpeechScratch } from '../src/audio-scratch.ts'

/**
 * `fixedId`: the name every scratch file of a test gets, so that a second one finds the first in its place.
 * `hostQuirk`: what the host of a test does to a file it opens.
 */
const { fixedId, hostQuirk } = vi.hoisted(() => ({
  fixedId: { value: undefined as string | undefined },
  hostQuirk: { value: undefined as ((file: FileHandle) => FileHandle) | undefined },
}))

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>()
  const open = async (...args: Parameters<typeof fs.open>): Promise<FileHandle> => {
    const file = await fs.open(...args)
    return hostQuirk.value === undefined ? file : hostQuirk.value(file)
  }
  return { ...fs, open }
})

vi.mock('node:crypto', async (original) => {
  const crypto = await original<typeof import('node:crypto')>()
  return { ...crypto, randomUUID: () => fixedId.value ?? crypto.randomUUID() }
})

const REFUSED = 'read_audio could not keep the sound to transcribe in a scratch file'

/** The variables the host's temporary directory is read from, on every platform. */
const TEMP_VARIABLES = ['TMPDIR', 'TEMP', 'TMP'] as const

let scratchDir: string
const former = new Map<string, string | undefined>()

/** Point the host's temporary directory somewhere for what follows. */
function useTempDir(dir: string): void {
  for (const name of TEMP_VARIABLES) process.env[name] = dir
}

beforeAll(async () => {
  for (const name of TEMP_VARIABLES) former.set(name, process.env[name])
  scratchDir = await mkdtemp(join(tmpdir(), 'neo-audio-scratch-'))
})

afterEach(async () => {
  fixedId.value = undefined
  hostQuirk.value = undefined
  useTempDir(scratchDir)
  for (const name of await readdir(scratchDir)) await rm(join(scratchDir, name), { recursive: true, force: true })
})

afterAll(async () => {
  for (const [name, value] of former) {
    if (value === undefined) Reflect.deleteProperty(process.env, name)
    else process.env[name] = value
  }
  await rm(scratchDir, { recursive: true, force: true })
})

/** A host that takes at most `most` bytes of each write it is handed, as a disk running out of room does. */
function takingAtMost(most: number): (file: FileHandle) => FileHandle {
  return (file) => {
    const write = file.write.bind(file)
    const less = (bytes: Uint8Array, offset: number, length: number, position: number) =>
      write(bytes, offset, Math.min(length, most), position)
    file.write = less as typeof file.write
    return file
  }
}

/** A second of sound, each sample its own value so that a misplaced byte shows. */
function samples(seconds: number): Buffer {
  const sound = Buffer.alloc(Math.round(seconds * SPEECH_SAMPLE_RATE) * 2)
  for (let index = 0; index < sound.length; index += 2) sound.writeUInt16LE((index / 2) % 65_536, index)
  return sound
}

describe('a scratch file', () => {
  it('is made empty in the temporary directory, under a name of its own, for its user alone', async () => {
    useTempDir(scratchDir)
    const first = await SpeechScratch.open(10, 'read_audio')
    const second = await SpeechScratch.open(10, 'read_audio')
    try {
      expect(dirname(first.path)).toBe(scratchDir)
      expect(basename(first.path)).toMatch(/^neo-read-audio-[\da-f-]{36}\.wav$/)
      expect(second.path).not.toBe(first.path)
      expect((await stat(first.path)).size).toBe(0)
      // Windows has no such bits to check.
      if (process.platform !== 'win32') expect((await stat(first.path)).mode & 0o777).toBe(0o600)
      expect(first.failure).toBeUndefined()
    } finally {
      await first.remove()
      await second.remove()
    }
    expect(await readdir(scratchDir)).toEqual([])
  })

  it('holds the sound it took as a WAV file a program can read, however the sound arrived', async () => {
    useTempDir(scratchDir)
    const scratch = await SpeechScratch.open(10, 'read_audio')
    const sound = samples(1.5)
    try {
      expect(await scratch.take(sound.subarray(0, 7))).toBe(true)
      expect(await scratch.take(sound.subarray(7, 20_001))).toBe(true)
      expect(await scratch.take(sound.subarray(20_001))).toBe(true)
      expect(await scratch.finish()).toBe(1.5)

      const file = await readFile(scratch.path)
      expect(file.length).toBe(44 + sound.length)
      expect(file.toString('latin1', 0, 4)).toBe('RIFF')
      expect(file.readUInt32LE(4)).toBe(36 + sound.length)
      expect(file.toString('latin1', 8, 16)).toBe('WAVEfmt ')
      // Sixteen bytes of format: plain samples, one channel, 16 kHz, 32000 bytes a second, two bytes and sixteen bits a sample.
      expect([file.readUInt32LE(16), file.readUInt16LE(20), file.readUInt16LE(22)]).toEqual([16, 1, 1])
      expect([file.readUInt32LE(24), file.readUInt32LE(28), file.readUInt16LE(32), file.readUInt16LE(34)]).toEqual([16_000, 32_000, 2, 16])
      expect(file.toString('latin1', 36, 40)).toBe('data')
      expect(file.readUInt32LE(40)).toBe(sound.length)
      expect(file.subarray(44).equals(sound)).toBe(true)
    } finally {
      await scratch.remove()
    }
    expect(existsSync(scratch.path)).toBe(false)
  })

  it('is made at a whole path, wherever the temporary directory is given from', async () => {
    // The program that reads the file runs in another directory than the harness.
    useTempDir(relative(process.cwd(), scratchDir))
    const scratch = await SpeechScratch.open(1, 'read_audio')
    try {
      expect(scratch.path).toBe(join(scratchDir, basename(scratch.path)))
    } finally {
      await scratch.remove()
    }
  })

  it('holds all of the sound on a host that takes its writes a piece at a time', async () => {
    useTempDir(scratchDir)
    hostQuirk.value = takingAtMost(30)
    const scratch = await SpeechScratch.open(1, 'read_audio')
    try {
      const sound = samples(0.1)
      expect(await scratch.take(sound)).toBe(true)
      expect(await scratch.finish()).toBe(0.1)
      const file = await readFile(scratch.path)
      // The header, longer than one such write, is whole too.
      expect(file.toString('latin1', 0, 4)).toBe('RIFF')
      expect(file.toString('latin1', 36, 40)).toBe('data')
      expect(file.readUInt32LE(40)).toBe(sound.length)
      expect(file.subarray(44).equals(sound)).toBe(true)
    } finally {
      await scratch.remove()
    }
  })

  it('holds a file of no sound at all', async () => {
    useTempDir(scratchDir)
    const scratch = await SpeechScratch.open(1, 'read_audio')
    try {
      expect(await scratch.finish()).toBe(0)
      const file = await readFile(scratch.path)
      expect(file.length).toBe(44)
      expect(file.readUInt32LE(40)).toBe(0)
    } finally {
      await scratch.remove()
    }
  })

  it('takes as much sound as it was made for and not a byte more', async () => {
    useTempDir(scratchDir)
    const scratch = await SpeechScratch.open(1, 'read_audio')
    try {
      expect(await scratch.take(samples(0.75))).toBe(true)
      // What would overflow it is refused whole, and what still fits after that is taken.
      expect(await scratch.take(samples(0.5))).toBe(false)
      expect(await scratch.take(samples(0.25))).toBe(true)
      expect(await scratch.take(Buffer.alloc(1))).toBe(false)
      // Full is not a failure of the host.
      expect(scratch.failure).toBeUndefined()
      expect(await scratch.finish()).toBe(1)
      expect((await stat(scratch.path)).size).toBe(44 + 32_000)
    } finally {
      await scratch.remove()
    }
  })

  it('is removed once and for all, whatever state it is in', async () => {
    useTempDir(scratchDir)
    const untouched = await SpeechScratch.open(1, 'read_audio')
    await untouched.remove()
    await untouched.remove()
    expect(existsSync(untouched.path)).toBe(false)

    const complete = await SpeechScratch.open(1, 'read_audio')
    await complete.take(samples(0.1))
    await complete.finish()
    await complete.remove()
    expect(existsSync(complete.path)).toBe(false)
  })

  it('is removed even when the host will not close it', async () => {
    useTempDir(scratchDir)
    hostQuirk.value = (file) => {
      const close = file.close.bind(file)
      // The host lets go of the file and then reports a write it had put off and lost.
      file.close = async () => {
        await close()
        throw new Error('a write the host had put off failed')
      }
      return file
    }
    const scratch = await SpeechScratch.open(1, 'read_audio')
    await scratch.take(samples(0.1))
    await expect(scratch.remove()).resolves.toBeUndefined()
    expect(existsSync(scratch.path)).toBe(false)
  })

  it('leaves alone what was put in its place, and says nothing of it', async () => {
    useTempDir(scratchDir)
    const scratch = await SpeechScratch.open(1, 'read_audio')
    await scratch.finish()
    await rm(scratch.path)
    await mkdir(scratch.path)
    // A directory is not removed like a file: the removal fails, and the read it served is over.
    await expect(scratch.remove()).resolves.toBeUndefined()
    expect(existsSync(scratch.path)).toBe(true)
  })
})

describe('a host that refuses the scratch file', () => {
  it('reports a file that cannot be made', async () => {
    useTempDir(join(scratchDir, 'no-such-directory'))
    const failure = await SpeechScratch.open(1, 'read_audio').then(() => undefined, (error: unknown) => error as Error)
    expect(failure?.message).toBe(REFUSED)
    expect((failure?.cause as NodeJS.ErrnoException).code).toBe('ENOENT')
  })

  it('does not take the place of a file that is already there', async () => {
    useTempDir(scratchDir)
    fixedId.value = 'taken'
    const first = await SpeechScratch.open(1, 'read_audio')
    try {
      await first.take(samples(0.1))
      const failure = await SpeechScratch.open(1, 'read_audio').then(() => undefined, (error: unknown) => error as Error)
      expect(failure?.message).toBe(REFUSED)
      expect((failure?.cause as NodeJS.ErrnoException).code).toBe('EEXIST')
      // The file that was there is as it was.
      expect(await first.finish()).toBe(0.1)
      expect((await stat(first.path)).size).toBe(44 + 3200)
    } finally {
      await first.remove()
    }
  })

  // Making a link takes a privilege on Windows that a test run does not have.
  it.skipIf(process.platform === 'win32')('does not write through a link put where it is about to be made', async () => {
    useTempDir(scratchDir)
    fixedId.value = 'linked'
    const target = join(scratchDir, 'somebody-elses-file')
    await writeFile(target, 'untouched')
    await symlink(target, join(scratchDir, 'neo-read-audio-linked.wav'))
    await expect(SpeechScratch.open(1, 'read_audio')).rejects.toThrow(REFUSED)
    expect(await readFile(target, 'utf8')).toBe('untouched')

    // A link to nothing is not followed either: no file appears where it points.
    const nowhere = join(scratchDir, 'not-there-yet')
    fixedId.value = 'dangling'
    await symlink(nowhere, join(scratchDir, 'neo-read-audio-dangling.wav'))
    await expect(SpeechScratch.open(1, 'read_audio')).rejects.toThrow(REFUSED)
    expect(existsSync(nowhere)).toBe(false)
  })

  it('gives up on a host that takes none of a write and fails nothing', async () => {
    useTempDir(scratchDir)
    hostQuirk.value = takingAtMost(0)
    const scratch = await SpeechScratch.open(1, 'read_audio')
    try {
      expect(await scratch.take(samples(0.1))).toBe(false)
      expect(scratch.failure?.message).toBe(REFUSED)
      expect((scratch.failure?.cause as Error).message).toBe('the host took none of the bytes it was handed')
      await expect(scratch.finish()).rejects.toThrow(REFUSED)
    } finally {
      await scratch.remove()
    }
  })

  it('names the tool the sound was kept for, which is not always read_audio', async () => {
    useTempDir(join(scratchDir, 'no-such-directory'))
    await expect(SpeechScratch.open(1, 'read_video')).rejects.toThrow('read_video could not keep the sound to transcribe in a scratch file')
    useTempDir(scratchDir)
    const scratch = await SpeechScratch.open(1, 'read_video')
    await scratch.remove()
    expect(await scratch.take(samples(0.1))).toBe(false)
    expect(scratch.failure?.message).toBe('read_video could not keep the sound to transcribe in a scratch file')
    await expect(scratch.finish()).rejects.toThrow('read_video could not keep the sound to transcribe in a scratch file')
  })

  it('remembers a write the host refused, stops taking sound, and cannot be completed', async () => {
    useTempDir(scratchDir)
    const scratch = await SpeechScratch.open(1, 'read_audio')
    expect(await scratch.take(samples(0.1))).toBe(true)
    // The file is closed under it, as a host out of room or a pulled disk would leave it: unwritable.
    await scratch.remove()
    expect(await scratch.take(samples(0.1))).toBe(false)
    expect(scratch.failure?.message).toBe(REFUSED)
    expect((scratch.failure?.cause as NodeJS.ErrnoException).code).toBe('EBADF')
    await expect(scratch.finish()).rejects.toThrow(REFUSED)
  })
})
