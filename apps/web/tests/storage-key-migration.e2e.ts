// Web e2e scenario: browser state saved before the NEO rename survives the
// upgrade.
//
// Before the rename the store engine persisted under `dsh.*` localStorage
// keys. It now persists under `neo.*` and adopts a `dsh.*` entry the first
// time the owning store reads its key (`readPersisted` in
// packages/client/runtime/src/client/contract/store.ts). The unit specs pin
// that rule over a storage double. What only the assembled application can
// show is that a browser carrying the old entries opens on what the user left
// — the selected session, the sidebar view, an unsent draft — and what is left
// of the old entries afterwards.
//
// The old entries are written on the scaffold's origin before the application
// has ever loaded there: the first navigation is answered with an empty
// document, so no store runs before the seed is in place. An init script would
// write them again on every load and hide whether a reload still needs them.
//
// Theme, language and the busy-state Enter preference are absent on purpose:
// they moved to the Host settings document before the rename, and no build
// since reads them from localStorage (settings-chrome.e2e.ts asserts they are
// never written there).
//
// Zero model calls: both sessions are seeded cold and only rendered. A stray
// stream would fail loud on the scaffold's route-only adapter.
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import {
  acknowledgeReloadConnectionLoss, launchWebScaffold, seedSession, watchConsole, type WebScaffold,
} from './scaffold.ts'
import { newEnglishPage, saveFailureShot } from './support.ts'

// Another scenario's committed fixture, reused read-only: this spec needs two
// cold sessions with a known final reply, not new recorded content.
const SEED = fileURLToPath(new URL('./snapshots/seeded-history/seed.jsonl', import.meta.url))
/** The seed's recorded final assistant text: the settled barrier for a rendered history. */
const SEED_FINAL_REPLY = 'DONE'
const CURRENT_ID = 'storage-migration-current-e2e'
const OTHER_ID = 'storage-migration-other-e2e'
const CURRENT_DRAFT = 'draft left in the selected session'
const OTHER_DRAFT = 'draft left in the other session'

const OLD_PREFIX = 'dsh.'
const OLD_OTHER_CHAT_KEY = `dsh.conversation.chat.${OTHER_ID}`

/**
 * What a build from before the rename left in the origin's localStorage, in
 * the JSON that build wrote: one entry per persisted store, plus the chat
 * entry of a second session that this page does not open at first.
 */
const OLD_ENTRIES: Readonly<Record<string, string>> = {
  'dsh.sessions.current': JSON.stringify({ sessionId: CURRENT_ID }),
  'dsh.workspace.view.v5': JSON.stringify({
    groupBy: 'flat',
    orderBy: 'updated',
    groupExpansion: {},
    sessionOrderByAccount: {},
    sessionUpdatedAtByAccount: {},
  }),
  [`dsh.conversation.chat.${CURRENT_ID}`]: JSON.stringify({
    selection: null, draft: CURRENT_DRAFT, view: null, inspect: null,
  }),
  [OLD_OTHER_CHAT_KEY]: JSON.stringify({
    selection: null, draft: OTHER_DRAFT, view: null, inspect: null,
  }),
  'dsh.trajectory.duration': 'true',
}

/**
 * Read every localStorage entry of the page's origin.
 * @param page - the page under test.
 * @returns the entries, in key order.
 */
async function readStorage(page: Page): Promise<Record<string, string>> {
  return await page.evaluate(() => Object.fromEntries(
    Object.keys(localStorage).sort().map(key => [key, localStorage.getItem(key) ?? '']),
  ))
}

/**
 * The keys still stored under the pre-rename namespace.
 * @param page - the page under test.
 * @returns the `dsh.*` keys, in key order.
 */
async function oldKeys(page: Page): Promise<string[]> {
  return Object.keys(await readStorage(page)).filter(key => key.startsWith(OLD_PREFIX))
}

/**
 * Parse one stored entry.
 * @param storage - entries from {@link readStorage}.
 * @param key - the entry to parse.
 * @returns the parsed value, or null when the entry is absent.
 */
function parsedEntry(storage: Record<string, string>, key: string): unknown {
  const raw = storage[key]
  return raw === undefined ? null : JSON.parse(raw) as unknown
}

describe('web e2e: browser state saved under dsh.* keys', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>

  const composerText = (): Promise<string> => page.locator('textarea').first().inputValue()

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    const seed = await readFile(SEED, 'utf8')
    await seedSession(scaffold, seed, CURRENT_ID)
    await seedSession(scaffold, seed, OTHER_ID)
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)

    // Same origin, no application: the entries exist before any store does.
    const entryDocument = `${scaffold.baseUrl}/`
    await page.route(entryDocument, route => route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><title>seed</title>',
    }))
    await page.goto(entryDocument, { waitUntil: 'load' })
    await page.evaluate((entries) => {
      for (const [key, value] of Object.entries(entries)) localStorage.setItem(key, value)
    }, OLD_ENTRIES)
    expect(await readStorage(page)).toEqual(OLD_ENTRIES)
    await page.unroute(entryDocument)

    await page.goto(entryDocument, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('opens on the saved state and moves each entry its stores read under neo.*', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-storage-migration-adopt'))
    // sessions.current: the saved selection is restored and its history renders.
    await expect.poll(() => page.getByText(SEED_FINAL_REPLY, { exact: true }).count(), { timeout: 15_000 }).toBe(1)
    await expect.poll(() => page.locator('[role="treeitem"][aria-selected="true"]').count(), { timeout: 10_000 }).toBe(1)
    // workspace.view: one flat list instead of the grouped default, which
    // would file both sessions under an Ungrouped section.
    await expect.poll(() => page.locator('[role="treeitem"][aria-selected="false"]').count(), { timeout: 10_000 }).toBe(1)
    expect(await page.getByText('Ungrouped', { exact: true }).count()).toBe(0)
    // conversation.chat.<session>: the unsent draft is back in the composer.
    await expect.poll(composerText, { timeout: 10_000 }).toBe(CURRENT_DRAFT)

    // Every store this page created has read its key by now; the session that
    // was not opened has no store yet, so its entry is where the old build left it.
    await expect.poll(() => oldKeys(page), { timeout: 10_000 }).toEqual([OLD_OTHER_CHAT_KEY])
    const storage = await readStorage(page)
    expect(storage[OLD_OTHER_CHAT_KEY]).toBe(OLD_ENTRIES[OLD_OTHER_CHAT_KEY])
    expect(storage[`neo.conversation.chat.${OTHER_ID}`]).toBeUndefined()
    expect(parsedEntry(storage, 'neo.sessions.current')).toMatchObject({ sessionId: CURRENT_ID })
    expect(parsedEntry(storage, 'neo.workspace.view.v5')).toMatchObject({ groupBy: 'flat', orderBy: 'updated' })
    expect(parsedEntry(storage, `neo.conversation.chat.${CURRENT_ID}`)).toMatchObject({ draft: CURRENT_DRAFT })
    expect(parsedEntry(storage, 'neo.trajectory.duration')).toBe(true)
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)

  it('adopts the draft of a session that is opened later', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-storage-migration-later-session'))
    await page.locator('[role="treeitem"][aria-selected="false"]').first().click()
    await expect.poll(composerText, { timeout: 15_000 }).toBe(OTHER_DRAFT)
    await expect.poll(() => oldKeys(page), { timeout: 10_000 }).toEqual([])
    const storage = await readStorage(page)
    expect(parsedEntry(storage, `neo.conversation.chat.${OTHER_ID}`)).toMatchObject({ draft: OTHER_DRAFT })
    // Leaving the first session did not cost it its own draft.
    expect(parsedEntry(storage, `neo.conversation.chat.${CURRENT_ID}`)).toMatchObject({ draft: CURRENT_DRAFT })
    expect(parsedEntry(storage, 'neo.sessions.current')).toMatchObject({ sessionId: OTHER_ID })
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)

  it('restores the same state on the next load from the neo.* entries alone', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-storage-migration-reload'))
    const warningStart = tripwire.warnings.length
    await page.reload({ waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    acknowledgeReloadConnectionLoss(tripwire, warningStart)
    await expect.poll(() => page.getByText(SEED_FINAL_REPLY, { exact: true }).count(), { timeout: 15_000 }).toBe(1)
    await expect.poll(composerText, { timeout: 10_000 }).toBe(OTHER_DRAFT)
    await expect.poll(() => page.locator('[role="treeitem"][aria-selected="false"]').count(), { timeout: 10_000 }).toBe(1)
    expect(await page.getByText('Ungrouped', { exact: true }).count()).toBe(0)
    expect(await oldKeys(page)).toEqual([])
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 60_000)
})
