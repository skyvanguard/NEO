# @neo/client-ui-layout

English | [中文](README.zh.md)

Shell plugin: three-column AppFrame (drag handles and concession chain) plus the `ctx.layout` panel-geometry service; it registers into the runtime-owned `root` slot and declares `sidebar`, `conversation`, `details`, and `conversation.empty`. The sidebar resize boundary is an invisible hit strip, while the details boundary retains its floating pill; only details shrinks during concession and then auto-closes. A closed sidebar retains a 56px control rail while details closes to zero width. Below 1024px the sidebar opens as the rail and the toggle re-expands it beside the squeezed center; on a frame too narrow to seat the default 280px sidebar beside a 480px center (under 760px — a phone), the first track stays at the rail and the sidebar floats over the conversation instead — capped so 48px of the frame stays uncovered, dimmed by a scrim whose tap dismisses it, and dismissed on its own when the current Session changes, since the navigation the reader asked for is underneath it. `ctx.layout.dismissSidebar()` is the same dismissal for a navigation gesture that changes no state (New Session on a blank Session, the row already current): it closes a floating sidebar and does nothing to one that keeps its track. The package also seats the theme presenter: it consumes resolved `ctx.theme` snapshots and projects them onto the document (`html { color-scheme }` for native UA chrome, `body[data-neo-dark-theme]` from the active color scheme, the theme's alias tokens as inline variables on body, and one owned `<meta name="theme-color">` whose content follows the computed body background). Measuring after palette and token application keeps the rendered background as the single color authority; disposing the presenter removes its metadata node with its other global writes.

AppFrame always mounts the conversation and details columns; a connected Session renders through `SessionProvider`. The transient layout store starts the sidebar at its default width and details closed, and it never reads or writes `localStorage`. Hero and other unselected states also derive a zero rendered details width without changing that stored preference. AppFrame retains the last non-blank Session id across those states: the first Session remains closed, an explicit details action opens the contract default width, returning to the same Session restores its unchanged width, and selecting a different Session closes details before paint. The conversation owner share is empty, while the sidebar owner share contains only `collapsed` and `width`; registrants obtain business data from standard hooks and actions from their own inject faces.

The `/client` exports are the plugin body (`apply`/`inject`), `LayoutController`, and the four owner-share interfaces. AppFrame, the panel store, and the concession solver remain package-internal.

## Model Experience

None, as the layout shell manages browser viewing state; nothing here reaches a model request.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

- **Panel geometry is transient** — reload restores the sidebar default and details closed; switching between distinct Session ids also closes details and forgets its dragged width, while unselected surfaces render details at zero width without modifying geometry.
- **Concession-chain auto-close derives a zero width without touching the preferred width** — the panel restores itself when the window widens; consumers must not read the stored details width as the rendered truth.
- **No scroll anchoring during squeeze reflow** — layout changes may move the reader's viewport.
- **The floating sidebar has no keyboard dismissal of its own** — the scrim is pointer-only and the sidebar's toggle button is the named control; the conversation under the scrim is not inert, so the keyboard still reaches it.
- **Deleting or archiving the current Session closes a floating sidebar** — the current Session moved, and the frame cannot tell list management from navigation.
- **A phone keeps the 56px rail** — the conversation gives up that strip at every width; folding the rail into a header control would need a toggle seat the conversation header does not declare.
- **Details has no narrow form** — the concession chain still closes it when the center cannot keep 640px beside it, so it cannot show on a phone or a portrait tablet.
