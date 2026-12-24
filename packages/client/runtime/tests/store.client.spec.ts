import { afterEach, describe, expect, it, vi } from 'vitest'
import { createSnapshotStore, defineStore, shallowEqual } from '../src/client/contract/store.ts'

interface State {
  a: { n: number }
  b: { list: string[] }
}

const init = (): State => ({ a: { n: 1 }, b: { list: ['x'] } })

afterEach(() => {
  vi.unstubAllGlobals()
})

/**
 * A localStorage double that refuses a write taking the stored characters
 * (keys plus values) past `quota`, the way a browser refuses one past its
 * origin quota. Overwriting an entry is charged only for the difference.
 */
function quotaStorage(quota: number, entries: [string, string][]): {
  backing: Map<string, string>
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
} {
  const backing = new Map(entries)
  const sizeOf = (key: string, value: string | undefined): number => value === undefined ? 0 : key.length + value.length
  const used = (): number => [...backing].reduce((sum, [key, value]) => sum + sizeOf(key, value), 0)
  return {
    backing,
    storage: {
      getItem: key => backing.get(key) ?? null,
      setItem: (key, value) => {
        if (used() - sizeOf(key, backing.get(key)) + sizeOf(key, value) > quota) {
          throw new DOMException('quota', 'QuotaExceededError')
        }
        backing.set(key, value)
      },
      removeItem: (key) => { backing.delete(key) },
    },
  }
}

describe('createSnapshotStore', () => {
  it('applies update through a draft and preserves untouched branch references', () => {
    const store = createSnapshotStore(init())
    const before = store.getSnapshot()
    store.update((d) => { d.a.n = 2 })
    const after = store.getSnapshot()
    expect(after).not.toBe(before)
    expect(after.a.n).toBe(2)
    expect(after.b).toBe(before.b)
  })

  it('notifies synchronously per update by default', () => {
    const store = createSnapshotStore(init())
    const seen: number[] = []
    store.subscribe(() => { seen.push(store.getSnapshot().a.n) })
    store.update((d) => { d.a.n = 2 })
    store.update((d) => { d.a.n = 3 })
    expect(seen).toEqual([2, 3])
  })

  it('coalesces a frame of updates into one notification in raf mode', () => {
    const frame: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frame.push(cb)
      return frame.length
    })
    const store = createSnapshotStore(init(), { flush: 'raf' })
    const spy = vi.fn()
    store.subscribe(spy)
    store.update((d) => { d.a.n = 2 })
    store.update((d) => { d.a.n = 3 })
    store.update((d) => { d.b.list.push('y') })
    expect(spy).not.toHaveBeenCalled()
    expect(frame).toHaveLength(1)
    frame.shift()!(0)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(store.getSnapshot().a.n).toBe(3)
    // Next frame batches independently.
    store.update((d) => { d.a.n = 4 })
    expect(frame).toHaveLength(1)
    frame.shift()!(0)
    expect(spy).toHaveBeenCalledTimes(2)
  })

  it('falls back to microtask batching in raf mode without requestAnimationFrame', async () => {
    const store = createSnapshotStore(init(), { flush: 'raf' })
    const spy = vi.fn()
    store.subscribe(spy)
    store.update((d) => { d.a.n = 2 })
    store.update((d) => { d.a.n = 3 })
    expect(spy).not.toHaveBeenCalled()
    await Promise.resolve()
    expect(spy).toHaveBeenCalledTimes(1)
  })

  it('unsubscribes raf-mode listeners', () => {
    const frame: FrameRequestCallback[] = []
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frame.push(cb)
      return frame.length
    })
    const store = createSnapshotStore(init(), { flush: 'raf' })
    const spy = vi.fn()
    const off = store.subscribe(spy)
    store.update((d) => { d.a.n = 2 })
    off()
    frame.shift()!(0)
    expect(spy).not.toHaveBeenCalled()
  })

  it('replaces state wholesale via set and freezes it outside production', () => {
    const store = createSnapshotStore(init())
    const next = init()
    store.set(next)
    expect(store.getSnapshot()).toBe(next)
    expect(() => { (store.getSnapshot().a).n = 9 }).toThrow()
  })

  it('freezes update produce output outside production (immer dev freeze)', () => {
    const store = createSnapshotStore(init())
    store.update((d) => { d.a.n = 2 })
    expect(() => { (store.getSnapshot().a).n = 9 }).toThrow()
  })

  it('rehydrates primitive state whole, not spread into index keys', () => {
    const backing = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, v) },
      removeItem: (k: string) => { backing.delete(k) },
    })
    const store = createSnapshotStore<string>('', { persist: { name: 'spec-draft' } })
    store.set('hello')
    const revived = createSnapshotStore<string>('', { persist: { name: 'spec-draft' } })
    expect(revived.getSnapshot()).toBe('hello')
  })

  it('persists to localStorage under the given name and rehydrates', () => {
    const backing = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, v) },
      removeItem: (k: string) => { backing.delete(k) },
    })
    const store = createSnapshotStore(init(), { persist: { name: 'spec-store' } })
    store.update((d) => { d.a.n = 42 })
    expect(backing.has('spec-store')).toBe(true)
    const revived = createSnapshotStore(init(), { persist: { name: 'spec-store' } })
    expect(revived.getSnapshot().a.n).toBe(42)
  })

  it('adopts a neo.* key\'s pre-rename dsh.* value once, moving it under the new key', () => {
    const backing = new Map<string, string>([['dsh.spec.view', JSON.stringify('flat')]])
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, v) },
      removeItem: (k: string) => { backing.delete(k) },
    })
    const store = createSnapshotStore<string>('tree', { persist: { name: 'neo.spec.view' } })
    expect(store.getSnapshot()).toBe('flat')
    expect([...backing.entries()]).toEqual([['neo.spec.view', JSON.stringify('flat')]])
    // A key with no value under either spelling starts from init.
    expect(createSnapshotStore<string>('tree', { persist: { name: 'neo.spec.other' } }).getSnapshot()).toBe('tree')
  })

  it('keeps the neo.* value when both spellings exist', () => {
    const backing = new Map<string, string>([
      ['neo.spec.view', JSON.stringify('current')],
      ['dsh.spec.view', JSON.stringify('stale')],
    ])
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, v) },
      removeItem: (k: string) => { backing.delete(k) },
    })
    expect(createSnapshotStore<string>('', { persist: { name: 'neo.spec.view' } }).getSnapshot()).toBe('current')
    expect(backing.get('dsh.spec.view')).toBe(JSON.stringify('stale'))
  })

  it('adopts the pre-rename value when the move cannot be written, and moves it on a later load', () => {
    const backing = new Map<string, string>([['dsh.spec.view', JSON.stringify('flat')]])
    let writable = false
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (!writable) throw new DOMException('quota', 'QuotaExceededError')
        backing.set(k, v)
      },
      removeItem: (k: string) => { backing.delete(k) },
    })
    expect(createSnapshotStore<string>('tree', { persist: { name: 'neo.spec.view' } }).getSnapshot()).toBe('flat')
    expect([...backing.entries()]).toEqual([['dsh.spec.view', JSON.stringify('flat')]])
    writable = true
    expect(createSnapshotStore<string>('tree', { persist: { name: 'neo.spec.view' } }).getSnapshot()).toBe('flat')
    expect([...backing.entries()]).toEqual([['neo.spec.view', JSON.stringify('flat')]])
  })

  it('never removes the pre-rename entry when the storage has no room for the copy', () => {
    const saved = 'a saved view that nearly fills the storage'
    const stored: [string, string] = ['dsh.spec.view', JSON.stringify(saved)]
    const { backing, storage } = quotaStorage(stored[0].length + stored[1].length + 8, [stored])
    const removed: string[] = []
    vi.stubGlobal('localStorage', {
      ...storage,
      removeItem: (key: string) => {
        removed.push(key)
        storage.removeItem(key)
      },
    })
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = createSnapshotStore<string>('', { persist: { name: 'neo.spec.view' } })
    expect(store.getSnapshot()).toBe(saved)
    expect(consoleError).not.toHaveBeenCalled()
    // The value is where it was and nowhere else: at no point was it absent
    // from both keys.
    expect([...backing.entries()]).toEqual([stored])
    expect(removed).toEqual([])
    // The price: while the storage stays this full a change is not persisted,
    // and the next load starts from the old entry.
    store.set(`${saved}!`)
    expect(consoleError.mock.calls.map((call): unknown => call[0])).toEqual(['snapshot store \'neo.spec.view\' persistence failed:'])
    consoleError.mockRestore()
    expect([...backing.entries()]).toEqual([stored])
    expect(createSnapshotStore<string>('', { persist: { name: 'neo.spec.view' } }).getSnapshot()).toBe(saved)
  })

  it('moves a pre-rename value whose copy was refused on a later load that has room', () => {
    const saved = 'a saved view that nearly fills the storage'
    const stored: [string, string] = ['dsh.spec.view', JSON.stringify(saved)]
    // Larger than the copy, so removing it leaves room for one.
    const filler: [string, string] = ['other.entry', 'x'.repeat(100)]
    const quota = stored[0].length + stored[1].length + 8 + filler[0].length + filler[1].length
    const { backing, storage } = quotaStorage(quota, [stored, filler])
    vi.stubGlobal('localStorage', storage)
    expect(createSnapshotStore<string>('', { persist: { name: 'neo.spec.view' } }).getSnapshot()).toBe(saved)
    expect([...backing.entries()]).toEqual([stored, filler])
    // Room is freed; the next load finds the old entry and moves it.
    backing.delete(filler[0])
    expect(createSnapshotStore<string>('', { persist: { name: 'neo.spec.view' } }).getSnapshot()).toBe(saved)
    expect([...backing.entries()]).toEqual([['neo.spec.view', stored[1]]])
  })

  it('hydrates from the pre-rename value when the storage refuses to remove the old entry', () => {
    const backing = new Map<string, string>([['dsh.spec.view', JSON.stringify('flat')]])
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, v) },
      removeItem: () => { throw new DOMException('refused', 'SecurityError') },
    })
    const rehydrationError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const store = createSnapshotStore<string>('tree', { persist: { name: 'neo.spec.view' } })
    expect(store.getSnapshot()).toBe('flat')
    expect(rehydrationError).not.toHaveBeenCalled()
    rehydrationError.mockRestore()
    // The copy was written before the removal was tried.
    expect([...backing.entries()]).toEqual([
      ['dsh.spec.view', JSON.stringify('flat')],
      ['neo.spec.view', JSON.stringify('flat')],
    ])
    // The new key is the one written and read from then on; the leftover old
    // entry does not come back.
    store.set('list')
    expect(backing.get('dsh.spec.view')).toBe(JSON.stringify('flat'))
    expect(createSnapshotStore<string>('tree', { persist: { name: 'neo.spec.view' } }).getSnapshot()).toBe('list')
  })
})

describe('defineStore', () => {
  const declare = () => defineStore({
    init: () => ({ selection: null as string | null, draft: '' }),
    actions: {
      select: (d, target: string) => { d.selection = target },
      setDraft: (d, text: string) => { d.draft = text },
      clearDraft: (d) => { d.draft = '' },
    },
  })

  it('create() yields a live instance: fresh init state, selector-visible action writes', () => {
    const inst = declare().create()
    expect(inst.store.getSnapshot()).toEqual({ selection: null, draft: '' })
    inst.actions.setDraft('hello')
    inst.actions.select('m1')
    expect(inst.store.getSnapshot()).toEqual({ selection: 'm1', draft: 'hello' })
    inst.actions.clearDraft()
    expect(inst.store.getSnapshot().draft).toBe('')
  })

  it('bakes draft-stripped actions that write through update (draft mutation, not replacement)', () => {
    const inst = declare().create()
    const before = inst.store.getSnapshot()
    inst.actions.setDraft('x')
    const after = inst.store.getSnapshot()
    expect(after).not.toBe(before)
    expect(after.selection).toBe(before.selection)   // untouched branch preserved (immer path)
  })

  it('creates independent instances per create() call (the handle is a spec, not a singleton)', () => {
    const handle = declare()
    const a = handle.create()
    const b = handle.create()
    a.actions.setDraft('only-a')
    expect(b.store.getSnapshot().draft).toBe('')
  })

  it('suffixes the persist key with the scope key: per-session persistence plus clearPersisted cleanup', () => {
    const backing = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, v) },
      removeItem: (k: string) => { backing.delete(k) },
    })
    const handle = defineStore({
      init: () => ({ draft: '' }),
      persist: 'spec.chat',
      actions: { setDraft: (d, text: string) => { d.draft = text } },
    })
    handle.create('s1').actions.setDraft('one')
    handle.create('s2').actions.setDraft('two')
    handle.create().actions.setDraft('root')
    expect(JSON.parse(backing.get('spec.chat.s1')!)).toEqual({ draft: 'one' })
    expect(JSON.parse(backing.get('spec.chat.s2')!)).toEqual({ draft: 'two' })
    expect(JSON.parse(backing.get('spec.chat')!)).toEqual({ draft: 'root' })
    // Rehydration honors the same suffixed key.
    expect(handle.create('s1').store.getSnapshot().draft).toBe('one')
    // Scope-death cleanup removes exactly the suffixed key.
    handle.create('s1').clearPersisted()
    expect(backing.has('spec.chat.s1')).toBe(false)
    expect(backing.has('spec.chat.s2')).toBe(true)
    expect(backing.has('spec.chat')).toBe(true)
  })

  it('adopts the pre-rename value of a scope-suffixed neo.* key', () => {
    const backing = new Map<string, string>([['dsh.spec.chat.s1', JSON.stringify({ draft: 'kept' })]])
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => { backing.set(k, v) },
      removeItem: (k: string) => { backing.delete(k) },
    })
    const handle = defineStore({
      init: () => ({ draft: '' }),
      persist: 'neo.spec.chat',
      actions: { setDraft: (d, text: string) => { d.draft = text } },
    })
    expect(handle.create('s1').store.getSnapshot().draft).toBe('kept')
    expect(backing.has('dsh.spec.chat.s1')).toBe(false)
    expect(JSON.parse(backing.get('neo.spec.chat.s1')!)).toEqual({ draft: 'kept' })
  })

  it('clearPersisted also removes a pre-rename entry whose move was refused, so it cannot come back', () => {
    const backing = new Map<string, string>([['dsh.spec.chat.s1', JSON.stringify({ draft: 'old' })]])
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: () => { throw new DOMException('quota', 'QuotaExceededError') },
      removeItem: (k: string) => { backing.delete(k) },
    })
    const handle = defineStore({
      init: () => ({ draft: '' }),
      persist: 'neo.spec.chat',
      actions: { setDraft: (d, text: string) => { d.draft = text } },
    })
    const adopted = handle.create('s1')
    expect(adopted.store.getSnapshot().draft).toBe('old')
    expect([...backing.keys()]).toEqual(['dsh.spec.chat.s1'])
    adopted.clearPersisted()
    expect(backing.size).toBe(0)
    expect(handle.create('s1').store.getSnapshot().draft).toBe('')
  })

  it('clearPersisted is a no-op without a persist declaration or without storage', () => {
    const inst = declare().create('s1')   // no persist key declared
    expect(() => { inst.clearPersisted() }).not.toThrow()
    const persisting = defineStore({
      init: () => ({ n: 0 }),
      persist: 'spec.nostorage',
      actions: { inc: (d) => { d.n += 1 } },
    }).create()
    // jsdom-less lane: localStorage may exist here, so simulate its absence.
    vi.stubGlobal('localStorage', undefined)
    expect(() => { persisting.clearPersisted() }).not.toThrow()
  })

  it('swallows storage failures in clearPersisted (same non-fatal contract as persistence)', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => { throw new Error('quota / private mode') },
    })
    const inst = defineStore({
      init: () => ({ n: 0 }),
      persist: 'spec.throwing',
      actions: { inc: (d) => { d.n += 1 } },
    }).create()
    expect(() => { inst.clearPersisted() }).not.toThrow()
  })
})

describe('shallowEqual', () => {
  it('matches one-level-equal objects and rejects deeper drift', () => {
    const leaf = { deep: 1 }
    expect(shallowEqual({ x: 1, y: leaf }, { x: 1, y: leaf })).toBe(true)
    expect(shallowEqual({ x: 1, y: { deep: 1 } }, { x: 1, y: { deep: 1 } })).toBe(false)
    expect(shallowEqual([1, 2], [1, 2])).toBe(true)
    expect(shallowEqual([1, 2], [2, 1])).toBe(false)
  })
})
