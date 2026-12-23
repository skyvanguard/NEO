# @neo/tool-fs

English | [中文](README.zh.md)

The **model-facing filesystem tools** — `read`, `read_image`, `read_video`, `write`, `edit`, `list_dir` — and their **executor**. This is the consumer layer of the filesystem stack: it owns tool names, JSON schemas, argument validation, prompt sections, **read windowing**, and result formatting. It reads/writes/edits through the `ctx.fs` provider contract ([`@neo/fs`](../fs)) **directly**. The freshness/observation policy is contributed by a separate plugin ([`@neo/fs-observation-policy`](../fs-observation-policy)) through the `fs/*` event gate; the tool is not method-coupled to it. Under a confining provider, the shared sandbox-policy service is required for per-session execution and the tool exposes escalation for filesystem mutations.

```ts ignore-check
// Default deployment: a ctx.fs provider, the policy plugin, then the tools.
await ctx.plugin(LocalFileSystem, { cwd: process.cwd() }) // @neo/fs-local
await ctx.plugin(FsPolicy)                             // @neo/fs-observation-policy (policy gate)
await ctx.plugin(LocalAttachmentStore, { neoHome })       // optional — enables durable read_image results
await ctx.plugin(LocalSubprocessRuntime)                  // optional — with attachments, enables read_video
await ctx.plugin(ToolFs)                                  // this package — read/write/edit, plus read_image and read_video
```

`@neo/fs-observation-policy` is **optional**: omit it and the tools run against the bare provider (unconditional write/overwrite/edit, no observed-state). A deployment that loads these tools is expected to also load it, so the behavior is read-before-write/edit.

`read_image` registers only while a durable `ctx.attachments` service is mounted — without one the deployment cannot commit image bytes, so the tool never appears. Execution additionally requires the exact routed model to declare `image` input (resolved through `ctx.llm.resolveModelInfo` from the session's latest request header, falling back to agent options); an unknown or text-only route gets a refusal result before any filesystem I/O, so a text route's durable history stays free of image blocks.

`read_video` registers only while `ctx.attachments` and `ctx.subprocess` are both mounted: its frames are stored like `read_image` images, and it gets them by running the host's `ffmpeg` and `ffprobe`. Whether those two programs are installed is only known when a call looks for them, so a host without them keeps the tool and each call returns a refusal that says to install ffmpeg. Execution requires the same image-capable route as `read_image`: the model receives frames, which are images.

## Config

All keys are optional; the defaults are the shipped read caps.

| Key | Default | Meaning |
|---|---|---|
| `readLimit` | `2000` | Default and maximum lines returned by one `read` call (the tool schema advertises it as the `limit` default). |
| `readMaxLineLength` | `2000` | Characters kept per line before truncation (the suffix names the cap). |
| `readMaxBytes` | `51200` | Byte cap on one `read` call's selected lines; overflow ends the window with a "capped" footer. |
| `readStreamMinSize` | `10485760` | Files at or above this size (or with unknown size) stream instead of loading whole into memory. |

## Tools (schemas per [the filesystem tool schemas Agent Note](../../../.agents/notes/implemented/feature/2026-06-17-filesystem-tool-schemas.md))

| Tool | Arguments | Behavior |
|---|---|---|
| `read` | `file_path`, `offset?`, `limit?` | Line-numbered UTF-8 content with a pagination footer. `offset` is 1-based; `limit` defaults to and caps at the configured `readLimit` (2000). |
| `read_image` | `file_path` | Reads a PNG/JPEG/WebP/GIF file through the bounded byte seam, persists it through `ctx.attachments.saveImage`, and returns an image block beside a small metadata envelope. It succeeds only when the exact routed model declares image input. |
| `read_video` | `file_path`, `start?`, `end?`, `frames?`, `width?` | Samples frames from an MP4/M4V/MOV/MKV/WebM/AVI file with the host's ffmpeg and returns them as image blocks after an envelope that states the video's duration, size, frame rate, codec and whether it has audio, and lists when each frame was on screen, in order. The instants sampled are the midpoints of `frames` equal slices of the range (8 by default, at most 20 and never more than the deployment's `maxImagesPerMessage`; the whole video by default; `end` equal to `start` samples that one instant). Each instant returns the frame on screen at it, and a frame on screen at several instants in a row is returned once. Frames are 896 pixels wide by default (160 to 1920, never enlarged). Audio is not read. |
| `write` | `file_path`, `content` | Create or fully replace a file. With the policy plugin: overwriting an existing file requires a prior `read` at the unchanged version; creating a new file does not. Without it: unconditional. |
| `edit` | `file_path`, then either non-empty `old_string` + `new_string` (+ `replace_all?`) or `edits[]` of those | Literal replacement; unique match required unless `replace_all` is true. `edits[]` applies several replacements in order on the running content and writes once, or not at all when one fails (the error names the failing position). A `not found` names the nearest near miss: copied `N: ` read prefixes, a window that differs only in whitespace, or the closest text, and quotes the file's own lines when they fit. With the policy plugin: requires a prior `read` (any window). When the file changed since that read, an edit that can apply only once (no `replace_all`, and no `new_string` that still contains its `old_string`) is matched once more against the current content and applied if each `old_string` is still there exactly once; every other edit, and text that is gone or no longer unique, keeps the stale refusal. Without it: unconditional. |
| `list_dir` | `path?`, `include_hidden?` | Direct children of a directory through `ctx.fs.listDir`: subdirectories first, then files with sizes; dot entries omitted unless asked; at most 500 inline with an omitted count. `glob` never returns directory entries, so this is the tree-shape primitive. |

Field names are snake_case to match Claude Code and existing harness tool schemas.

Canonical successes are `read` → `{ path, offset, lines: [{ number, text }], totalLines }`, `read_image` → `{ path, image: { attachmentId, mediaType, bytes, width, height, name? } }`, `read_video` → `{ path, video: { durationSeconds, width, height, frameRate?, codec, hasAudio }, frames: [{ atSeconds, untilSeconds?, image }], caution?: { complaint, lastFrameSeconds } }` with each `image` shaped like `read_image`'s, `write` → `{ path, operation: 'create' | 'update', before: string | null, after }`, and `edit` → `{ path, before, after }`, and `list_dir` → `{ path, entries: [{ name, type, size? }], omitted }`. Native renderers preserve the line-numbered read and mutation acknowledgements below. `write`/`edit` derive replayable diff-card metadata, and `read` derives a replayable read-card window `{ path, offset, lines, totalLines, lang? }`, from these canonical values; the canonical values themselves are execution-local and are not added to `tool/result`, only the derived presentation metadata is persisted.

## The tool is the executor; policy is an event gate

The tools do **not** inject a policy service or inspect any cache. Each tool resolves the path via `ctx.fs.resolve(path, { cwd, signal })` — passing the calling agent's session cwd (`exec.agent.session.header.cwd`) so a relative path resolves against the session's workspace, matching `dsh-tool-bash`, and forwarding tool cancellation through resolution (see [the per-session cwd Agent Note](../../../.agents/notes/implemented/architecture/2026-07-02-fs-per-session-cwd.md)) — then:

- **read** — one `ctx.fs.stat` (type + size routing + version), then `readText`/`streamText`, then builds the line window, then emits `fs/observed` with a plain `ctx.emit`. (1 stat.)
- **read_image** — validates the argument, extension, attachment availability, deployment media types, and the image-capable route before any I/O; then one `ctx.fs.stat` (recording an `absent` observation for a missing target, like `read`), a bounded `ctx.fs.readBytes` capped at the smaller of `imageLimits.maxImageBytes` and `imageLimits.maxMessageImageBytes` (the result is one message carrying one image), `attachments.saveImage` (content-addressed, so the image block references a durably committed object by the time `tool/result` is appended), and finally `fs/observed`. (1 stat.)
- **read_video** — validates attachment availability, the arguments, the extension, JPEG acceptance and the image-capable route before any I/O; then one `ctx.fs.stat` (recording an `absent` observation for a missing target), `ctx.subprocess.resolveExecutable` for `ffprobe`, `ffmpeg` and `prlimit` (the last may be missing), one `ffprobe` run for the facts, one `ffprobe` run that lists the timestamp of every frame (a second one first, when the file states no duration), and one `ffmpeg` run per distinct frame that seeks to that frame's own timestamp and writes a single JPEG to its standard output, which is saved through `attachments.saveImage`. It never emits a `present` observation: the tool does not read the file through `ctx.fs`, so it has no version to record, and watching a video is not a read that should unlock a `write` over it. (1 stat.) See [the video section](#how-read_video-runs-ffmpeg) for the process arguments.
- **write** — `ctx.waterfall('fs/write-intent', target, exec, () => undefined)` for the optional guard, then `ctx.fs.writeText(target, content, intent)`, then `fs/observed`. (0 stat.)
- **edit** — `ctx.waterfall('fs/edit-intent', target, exec, () => undefined)` for the optional guard, then `ctx.fs.editText(target, edit, intent)`, then `fs/observed`. (0 stat.) A guarded edit refused with `FS_STALE_VERSION` calls `ctx.fs.editText(target, edit)` once more without the guard when every edit of the call can apply only once: it has no `replace_all`, and its `new_string` does not contain its `old_string` (compared over LF line endings, as the provider matches). For such an edit, finding `old_string` exactly once is a sufficient precondition on content the session has not read: applying it removes that text, so it does not land twice unless the text around the replacement happens to rebuild `old_string`, the provider still serializes and writes atomically, and nothing else in the file is touched. An insertion that keeps its anchor is excluded because it would apply again to a file where the same change was already made. `FS_EDIT_NOT_FOUND`, `FS_AMBIGUOUS_EDIT`, or a second `FS_STALE_VERSION` (the file is gone) from that call restore the original stale refusal; any other failure is reported as itself. After such an edit the tool emits `fs/observed` with the version the session had read, not the one the edit produced: listeners still learn of the mutation, and the policy keeps refusing `write`, `replace_all` and repeatable edits until the session observes the file again, normally with a `read`. In the session logs that motivated this, every such refusal followed a shell command of the agent's own that named the file, three in four were followed by a re-read and the very same edit, and about three in four of the refused edits replaced their `old_string`.

The tool passes `exec` (the tool-execution context) as the opaque `actor` on every dispatch. The default thunks return `undefined` (the unconstrained bare provider). When `@neo/fs-observation-policy` is loaded it occupies the single decision slot — returning `createIfAbsent`/`replaceIfVersion`/`{ version }` or throwing `FS_NOT_OBSERVED` — and records on `fs/observed`. Backend errors (`FsError`) and a thrown `FS_NOT_OBSERVED` flow through `ToolRuntime.execute()` and become `isError` tool results with their `{ name, code }` attached.

When `ctx.fs.sandboxMode` reports confinement, write/edit advertise `sandbox_permissions` and `justification` and resolve approved retries through `ctx.approval`. A strictly wider mode requires approval and applies to that one call; a target equal to or weaker than the call's effective mode is a no-op, so the mutation runs at the effective mode without approval, because the sandbox never narrows a call. The policy owner contributes capability-neutral standing policy; the tool results retain operation-specific denial and retry guidance.

## How `read_video` runs ffmpeg

The file is untrusted input to a media parser, and the two programs run as ordinary `ctx.subprocess` children with no sandbox around them, like the search tools' ripgrep. What bounds them is their arguments and the tool's own limits:

- **One container parser, chosen by the extension.** `.mp4`, `.m4v` and `.mov` are read with `-f mov`, `.mkv` and `.webm` with `-f matroska`, `.avi` with `-f avi`. ffmpeg never guesses the format from the content, so a playlist or a concatenation script stored under a video extension fails to parse instead of being followed to other files or addresses. A video stored under another container's extension is refused for the same reason.
- **Local files only.** `-protocol_whitelist file` on both programs, and the input is passed as `file:<absolute path>`, so a name that starts with a dash or contains a colon is still read as a file.
- **A bound on picture size.** `-max_pixels` is 9,437,184 (4096x2304, room for 4K in its common shapes), or the attachment store's `maxImagePixels` when that is lower, so the decoder refuses a larger picture before allocating it. The bound is tighter than the one for still images because what a decoder allocates follows the picture size the file declares, not the size of the file; the measurements are below.
- **Two decoder threads** (`-threads 2`), and one each for the scaling filter and the JPEG encoder of a frame (`-filter_threads 1`, and `-threads 1` on the output). ffmpeg's default is one per core, each holding pictures of its own.
- **One read at a time.** The tool is not declared concurrency-safe, so the sibling calls of one turn, and of one `run_code` program, run one after another. That says nothing about sub-agents, which run their tools in parallel, or about other sessions of the same process, so the module also keeps a line: the media work of a read, from its probe to its last frame, waits for the reads asked for before it, whoever asked. Reads wait whole instead of program by program, because interleaved reads would all finish late together. A call cancelled or timed out while it waits gives up at once, and a program is only reported as failed or cancelled once its process has ended, so the line never moves on with one still alive.
- **A cap on address space where the host has `prlimit`.** Each program is started as `prlimit --as=2147483648 -- <program> …`, so the kernel refuses it memory past 2 GiB whatever the file declares. `prlimit` is part of util-linux; on a host without it (macOS, Windows, a minimal container) the programs run with the other bounds only. The cap was chosen from the measurements below.
- **No track stored in another file.** A QuickTime file can name another file as the home of a track. ffmpeg does not follow that by default; `-enable_drefs 0 -use_absolute_path 0` keep it so for `.mp4`, `.m4v` and `.mov`.
- **Bounded output.** The probe's output is capped at 64 KiB. The timestamp listing is consumed as it arrives and never held: one number per sampled instant is kept, whatever the length of the video, and a line longer than 64 characters is skipped, not kept. A frame is read from the pipe up to the store's `maxImageBytes`; past that the process is terminated and the frame is refused. Frames that together pass `maxMessageImageBytes` refuse the call.
- **Bounded time.** The call has a 120-second budget (`timeoutMs`); the budget and caller cancellation abort `exec.signal`, which terminates the running process tree.
- **No standard input**, no audio, subtitle or data streams (`-nostdin -an -sn -dn`), and only the first video stream (`-map 0:v:0`).

### Which frame answers for an instant

ffmpeg's `-ss <t>` returns the first frame at or after `t`. On a file with a steady frame rate that is within one frame of the picture on screen. On a file that stores a frame only when the picture changes, as screen recorders commonly write them, it is the next change, however far ahead, and past the last change it is nothing. Measured on a 24-second H.264 clip whose picture holds from 2 s to 12 s and from 14 s to the end: `-ss 7` returned the picture of 12 s, and `-ss 20` returned none.

So the tool does not seek to the sampled instant. It lists the timestamp of every frame first (`ffprobe -select_streams v:0 -show_entries packet=pts_time,dts_time -of csv=p=0`, which decodes nothing), keeps for each sampled instant the last frame at or before it, and seeks to that frame's own timestamp, which returns that frame. Timestamps count from the container's `start_time`, as `-ss` does. A frame on screen at several sampled instants in a row is decoded and returned once, with the span it covers. Checked on the reference host on eleven files (MP4, MKV, WebM and AVI; steady and irregular frame rates; B-frames; a container clock starting at 100 s): 137 of 138 seeks to a listed timestamp returned exactly that frame. The exception was the first frame of an AVI with B-frames, where the decoder returned the second.

The length of the video is the duration the container states, which is the timeline a player shows: when the sound outlasts the pictures, the last frame answers for the rest. Two corrections apply. A file written to a pipe states none, and a browser's recorder leaves WebM files like that; its length is then the timestamp of its last frame plus one frame interval, found with a second listing pass (plus one millisecond when the file states no frame rate either, so that its last frame can still be asked for). And Matroska states where its timeline ends, not how long it runs, so for `.mkv` and `.webm` the container's start is subtracted: `ffprobe` reports a three-second clip on a clock that starts at 100 s as lasting 103 s.

A file cut short, such as a download that stopped part way, still states its whole length. `ffprobe` lists the frames that are there, exits with 0 and says `File ended prematurely` (Matroska) or `Invalid NAL unit size` (an MP4 whose index came first) on its error stream. Left at that, the last readable frame would answer for every later instant, and a minute-long file holding 18 seconds would list `18.75 s to 56.25 s (unchanged)`. So when the listing complains but still lists frames, the read succeeds with a warning that quotes the complaint and says where the readable frames end; the value a program receives carries the same as `caution`. The listing decodes nothing, so damage that only shows when a frame is decoded gives no warning: such a frame fails to decode, or comes back as the decoder patched it.

### What it costs

Each distinct frame is its own `ffmpeg` process that seeks before opening the input (`-ss <timestamp> -i <file> -frames:v 1`), so its cost is one seek and the pictures from the previous keyframe, whatever the length of the video. The processes run one after another. Measured on the reference host on a ten-minute 720p H.264 file with a keyframe every 8.3 seconds: the probe takes 0.13 seconds, the listing 0.26 seconds, and a read of 16 frames 6.8 seconds in all, with about 85 MB at the peak of a frame's process (146 MB and 0.05 seconds less per frame with ffmpeg's default thread count). The listing reads the whole file once, so its time grows with the file: 1.9 seconds for 100 minutes in 1.08 GB, with the file already in the page cache. Two alternatives were measured on the same ten-minute file with default threads: one pass over the whole file with the `fps` filter took 4.6 seconds and 163 MB, and its time grows with the length of the video because it decodes all of it; one process opening sixteen seeking inputs took 4.2 seconds and 1.7 GB.

Memory follows the picture size a file declares. A 30 KB file declaring 3840x2160 pictures in 10-bit 4:4:4 H.264 took 1.04 GB to decode one frame and 0.42 GB to probe, with two threads; an ordinary 4K clip (8-bit 4:2:0) took 0.19 GB. The same construction at 7680x4320, in 115 KB, took 3.9 GB, and 5.6 GB with ffmpeg's default threads. That is why pictures past about 4K are refused instead of being accepted up to the 40 million pixels of a still image.

The picture bound is per stream, and `ffprobe` and `ffmpeg` both open a decoder for every stream of a Matroska file while they work out what it holds, including the streams the tool never asks for. The 30 KB track above copied 4 times into one file took 1.56 GB at each of the three steps, and copied 16 times, 6.1 GB (the same 16 tracks in an MP4 took 1 GB). ffmpeg's `-max_streams` would refuse such a file, and with it ordinary Matroska files that carry many fonts and subtitle tracks, so the tool caps the address space of each program instead. With `-threads 2` and one thread each for the filter and the encoder, the smallest cap at which one frame could still be decoded was 384 MiB for 720p H.264, 512 MiB for 4K H.264, 576 MiB for 4K ProRes 4444 and for 4096x2304 H.264, 704 MiB for 4K 10-bit HEVC, 832 MiB for 4K 10-bit AV1 and for 4K 10-bit 4:4:4 VP9, and 960 MiB for 4K 12-bit 4:4:4 HEVC; the probe and the listing needed 320 MiB for every file tried. Under the 2 GiB cap the 16-track file peaked at 1.83 GB: its decoders failed to get their buffers, the listing still exited with 0, and a frame was still returned, with the warning described above.

### Why the timestamps are one list

Timestamps are one numbered list in the envelope and the images follow in the same order, with no label between them. OpenAI-compatible chat-completions routes deliver a tool result's text first and all its images afterwards in one following user message, so a label in front of each image would arrive as a list anyway; the order is the only thing that ties a frame to its instant on every route.

## `fs/observed` is fire-and-forget

`fs/observed` fires AFTER the read/read_image/write/edit already succeeded, via a plain `ctx.emit`. A listener is contractually a synchronous, side-effect-only recorder (`@neo/fs-observation-policy`'s is a `WeakMap.set`); the tool does not guard the emit, so a listener that throws would surface as the tool's `isError` result — async or fallible observation does not belong on this event.

`read` opts into concurrent scheduling because its only mutation is the synchronous version recorder. Recorder races fail closed when a later `write` or `edit` re-checks the version under its target lock; both mutation tools remain exclusive. See the [parallel tool-call Agent Note](../../../.agents/notes/implemented/feature/2026-07-10-parallel-tool-call-execution.md).

The package root exports only the Cordis plugin contract (`name`, `inject`, `Config`, and `apply`). Read rendering (line windowing + output formatting) lives in `src/read-render.ts` (Cordis-free, independently unit-tested); `src/read.ts`/`read-image.ts`/`write.ts`/`edit.ts`/`list-dir.ts` are the tool executors and `src/index.ts` composes them.

## Model Experience

### System prompt

#### What the model sees

Every request in this plugin's registration scope receives the independently registered read, write, and edit guidance below. Scoped tool restrictions can hide schemas without removing these sections.

##### Read guidance

```markdown
Use the read tool — not shell commands like cat — to inspect text files. Results include line numbers. Use offset and limit to continue reading large files.
```

##### Write guidance

```markdown
Use the write tool to create files or completely replace file contents. Existing files are overwritten, so read an existing file first (the default fs-observation-policy requires it) and prefer edit for targeted changes.
```

##### Edit guidance

```markdown
Use the edit tool for targeted changes to existing UTF-8 text files. It replaces literal old_string with new_string; by default old_string must appear exactly once. If old_string appears multiple times, provide a more specific old_string or set replace_all to true. Read the file first (the default fs-observation-policy requires it), unless you just created or edited it in this session.
```

#### Token effect

Fixed guidance cost per request while the plugin is active, even when a restriction hides one or more tools.

#### KV Cache effect

Prefix-stable while the plugin scope and guidance text are unchanged. Tool restrictions do not remove this section, but plugin activation or disposal may invalidate reuse from it.

### Tool schemas

#### What the model sees

The model sees the generated [`read`, `read_image`, `read_video`, `write`, and `edit` schemas](../../../docs/tool-catalog.md#neotool-fs), with snake_case arguments. `read_image` appears only while a durable attachment store is mounted, and `read_video` only while a subprocess service is mounted too; the schemas themselves are route-independent, and the strict gate refuses at execution. Scoped tool restrictions can remove any definition for one agent.

#### Token effect

Fixed schema cost on every request in that tool view.

#### KV Cache effect

Prefix-stable while the visible tool definitions and order are unchanged. Registration lifecycle or scoped restrictions may invalidate reuse from the first changed schema token. The result types are part of the generated Code Mode SDK, so a release that changes one (as the optional `changedSinceRead` of `edit` did) makes every live session read its context again once.

### Read result

#### What the model sees

A successful read is exactly `<path><displayPath></path>`, newline, `<type>file</type>`, newline, `<content>`, numbered lines as `<lineNumber>: <text>`, a blank line, one footer, and `</content>`. The footer is exactly `(Output capped. Showing lines <start>-<end>. Use offset=<next> to continue.)`, `(Showing lines <start>-<end> of <total>. Use offset=<next> to continue.)`, or `(End of file - total <total> lines)`. A long line ends exactly `... (line truncated to <max> chars)`. A missing read still returns `FS_NOT_FOUND`, but it records confirmed absence for the calling session; after an externally deleted file is re-read, a retried `write` can safely recreate it through the provider's no-replace guard.

#### Token effect

Read output is capped by `readLimit`, `readMaxLineLength`, and `readMaxBytes`; the retained call and result are resent until compaction.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

### Image read result

#### What the model sees

A successful `read_image` returns `<path><displayPath></path>`, `<type>image</type>`, and a `<content>` envelope naming the media type, dimensions, and byte size, followed by the image itself as a native image block. The session log stores only the durable `sha256:` attachment reference; the routed provider re-reads and digest-verifies the bytes on each request.

#### Token effect

The image is billed on every later request until compaction. Each call is independently bounded by the attachment store's `maxImageBytes`/`maxImagePixels`; repeated successful calls accumulate history, and content addressing deduplicates only the stored bytes, not the per-request token cost.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

### Video read result

#### What the model sees

A successful `read_video` returns one text block and then one image block per frame. The text is `<path><displayPath></path>`, `<type>video</type>`, and a `<content>` envelope with three parts: a line of facts, such as `h264 video, 1280x720 px, 30 fps, 95.4 s, with an audio track (not included)` (the size is the displayed one, after the rotation a phone recording asks for; the frame rate is omitted when the file states none; a video without audio says `no audio track`), the line `<n> frames follow as images, in this order:`, and one numbered line per frame saying when it was on screen. That is the sampled instant, such as `3. 31.25 s`, or a span of them, such as `3. 31.25 s to 53.75 s (unchanged)`, when the same frame was on screen at several sampled instants in a row; the frame is then returned once, so a call can return fewer frames than it asked for. A single frame is announced as `1 frame follows as an image:`. A frame the decoder gives no picture for is left out of the list, so the list always matches the images. When the listing of the frames complained, one more line follows the facts: `Warning: the file was not read cleanly (<the program's complaint>); it may be incomplete. Its last readable frame is at <t> s, and whatever is listed past that time is that frame again, not what the video held then.` Like `read_image`, the session log stores only the durable `sha256:` references.

#### Token effect

Every frame is an image billed on every later request until compaction, and a call returns up to 20 of them; a picture that stays on screen costs one image however many sampled instants it covers. The cost of a frame grows with its area: on the reference model about 150 tokens at 448 pixels wide, 600 at 896 and 1,230 at 1280 for 16:9 video. The default of eight 896-pixel frames is therefore about 5,000 tokens for a 16:9 source at least that wide. Width also decides what can be read: a line of 20-pixel text in a 720p screen recording was read correctly at 896 and at 1280 and invented at 448. The tool's description tells the model both things, so it can start wide and narrow the range instead of raising the frame count.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries. Registering the tool adds its schema to the tool view, which changes the request prefix once for every live session.

### Write and edit results

#### What the model sees

Write returns the exact five-line envelope `<path><displayPath></path>`, `<type>file</type>`, `<content>`, `Created file` or `Updated file`, then `</content>`. Edit returns exactly `The file <displayPath> has been updated successfully.`, for `replace_all` `The file <displayPath> has been updated. All occurrences were successfully replaced.`, or for several edits `The file <displayPath> has been updated. All <count> edits were applied.` When the file had changed since the session last read it and the edit was applied to its current content, the single-edit and several-edits texts end with ` The file had changed since it was last read; old_string still matched its current content exactly once, so the edit was applied to it. Read the file again before relying on any other part of it or writing it whole.` and the value a program receives carries `changedSinceRead: true`; the field is absent otherwise. Every such edit of the file carries the notice until the session observes the file again. The full write or replacement text remains in the assistant tool-call arguments.

#### Token effect

Success text is small, but large mutation arguments and any result are resent until compaction.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

### Tool errors

#### What the model sees

Failures are normalized as `Error: <message>`. This package's stable validation and read messages are `file_path must be a non-empty string`, `limit must be less than or equal to <max>`, `old_string must be a non-empty string`, `old_string and new_string must differ`, `cannot read "<path>": not found`, `cannot read "<path>": not a regular file`, `offset <offset> is out of range for "<path>" (<total> lines)`, `cannot read "<path>": read_image only accepts PNG/JPEG/WebP/GIF paths`, `cannot read "<path>" as an image: model "<model>" does not declare image input; switch to an image-capable model to read images`, the `read_video` refusals listed below, and the mismatch repair `cannot read "<path>": the <ext> extension declares <type>, but the bytes use a different image format; rename the file to match its actual format if it is PNG/JPEG/WebP/GIF, or convert it to one of those formats`; provider and policy templates are quoted in their package READMEs. Guarded-mutation failures additionally carry their recovery instruction in the message, appended by this package's model-facing error wrapper: `FS_STALE_VERSION` gets `— re-read the file, then retry`, and `FS_NOT_OBSERVED` gets `— read the file, then retry`; the structured code is preserved. After that reread confirms absence, edit reports `FS_NOT_FOUND` instead of repeating a stale remedy, while write uses guarded creation. An edit reaches the stale message only after its second match against the current content failed or was not attempted (`replace_all`, or a `new_string` that contains its `old_string`). A `not found` may end with a colon and a quote of the file that is at most 30 lines and at most 2,000 characters, as described in the [provider README](../fs-local/README.md).

`read_video` refuses with `cannot read "<path>": read_video only accepts MP4/M4V/MOV/MKV/WebM/AVI paths`, `start must be a number of seconds, zero or more`, `end must be a number of seconds, not less than start`, `frames must be an integer between 1 and <n>` (`<n>` is 20, or the deployment's `maxImagesPerMessage` when that is lower, in which case the message ends with ` (the most images this deployment accepts in one message)`), `width must be an integer between 160 and 1920`, and, each after `cannot read "<path>" as a video: `, with `no attachment service is mounted`, `JPEG images are not accepted by this deployment`, `model "<model>" does not declare image input; switch to an image-capable model to read videos`, `ffmpeg and ffprobe were not found on the host; install ffmpeg to read videos`, `it is not a readable <ext> file (<a line of the program's error>)`, `it has no video stream`, `its duration could not be determined`, `its pictures exceed the <n> pixel limit for video frames`, `start (<s> s) is at or past its end (<d> s)`, `the frame at <t> s could not be decoded (<a line of the program's error>)`, `the frame at <t> s is larger than the <n> bytes this deployment accepts for one image; ask for a smaller width`, `its frames exceed the <n> bytes of images this deployment accepts in one message; ask for fewer frames or a smaller width`, and `no frame could be decoded between <a> s and <b> s`. A quoted program line is the first non-empty line of the last 4 KiB the program wrote to its error stream, cut at 200 characters, with control and format characters replaced by spaces; when the program wrote nothing the parentheses are left out. A program that ran out of the memory it is allowed is reported this way, with ffmpeg's own words for it. A program that cannot be started, or whose output pipe fails, gives `read_video could not run <program>`. A cancelled or timed-out call says `read_video was aborted before completion (tool timeout or caller cancellation)`.

#### Token effect

Only a failing call adds these retained tokens.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

- **No model-facing directory listing ships** — `ctx.fs.listDir` serves provider code such as skill discovery, while the sibling [`dsh-tool-fs-search`](../tool-fs-search/) package supplies ripgrep-backed `glob` and `grep` rather than extending the filesystem seam.
- **`read` handles UTF-8 text files only** — images use the separate extension-routed `read_image` tool and videos `read_video`; PDF and audio remain deferred. A directory target is `FS_NOT_REGULAR_FILE`.
- **`read_video` shows pictures, not sound, and only what it samples** — the audio track is reported and not read, and anything that happens between two sampled instants is not seen; the model has to narrow the range and call again to look closer. Sampling is even in time, not by scene change.
- **ffmpeg runs unconfined** — the arguments keep it to one local file, one container parser, a bounded picture and two decoder threads, and the call is time-boxed, but a flaw in a decoder is a flaw in a process with the harness's own permissions, and every decoder compiled into the host's ffmpeg can be reached. A deployment that reads videos from untrusted sources should keep ffmpeg patched; running it under the sandbox seam is deferred.
- **Memory is capped only where `prlimit` exists** — one read runs at a time on every host, per process of the harness (two processes on one host each keep their own line), but the 2 GiB of address space per program holds only where `prlimit` is installed. Without it nothing but the picture bound and the thread count limits a program, and a Matroska file with many video tracks multiplies what the picture bound allows: 6.1 GB was measured for 16 of them. A program that runs out of the memory it is allowed fails like any other: the file is reported as not readable or a frame as not decodable, in ffmpeg's own words, or the read still succeeds with the warning, as the 16-track file did. The heaviest ordinary file tried needed 960 MiB. If the harness itself runs under a hard address-space limit below 2 GiB, `prlimit` cannot raise it and every read fails with `prlimit`'s message.
- **Reads wait for each other** — a read that is slow, such as the listing of a very large file on a slow disk, holds the line for up to its own 120 seconds, and a call waiting behind it spends its own budget waiting. A program the operating system cannot kill would hold the line until the harness restarts.
- **The three programs are found on `PATH`** — `ffprobe`, `ffmpeg` and `prlimit` are resolved like any command the shell tools run, so a deployment whose `PATH` includes a directory the agent can write to is exposed through them as through any other program.
- **Pictures past about 4K are refused** — a 5K screen recording or an 8K video exceeds the 9,437,184-pixel bound, which exists because of what a decoder allocates for a picture that size.
- **A video with non-square pixels is returned as stored** — the size reported and the frames returned are not stretched to the shape a player would show.
- **Frames are untrusted content** — text visible in a frame reaches the model like the text of any image it reads.
- **`read_video` needs ffmpeg on the host** — it is a system package, not a dependency of this repository. Without it the tool stays visible and every call returns the refusal that says so.
- **The model's native video input is not used** — llama.cpp accepts a video content part and samples it itself, for fewer tokens per second of video than a frame a second costs here (74 against about 150 at 360p-class sizes, 262 against about 1,230 at 720p); that would need a video block through the model seam, the adapter, attachments, the session log, compaction and the token meter, resends the whole file with every request, and gives no control over range or resolution. Frames as images work on every image-capable route.
- **The route gate races a concurrent model switch** — `read_image` checks the latest routed model at execution; a switch committed between that check and the next request can leave an image block on a route that rejects image content. The Web host already refuses switching an image-bearing session to a text-only model; other front doors own their equivalent guard.
- **Extension-declared media type** — the extension selects the declared type and the attachment store's magic-byte validation stays authoritative; a correctly formatted image under a wrong extension is refused with the rename remedy rather than sniffed.
- **No inline image preview on the tool-result card** — UI surfaces render the image result generically (the durable reference, not pixels); inline rendering is deferred to the UI packages.
- **An edit matched against changed content is announced only in its result** — the notice and `changedSinceRead` reach the model when it reads the result; a `run_code` program that discards the value leaves the model unaware that the rest of the file may differ from what it read. The replaced text itself is always exactly what the edit named, and the guard still refuses a whole-file `write` until the file is read.
- **The second match runs at once, on a file known to have changed** — a writer in another process that is still rewriting the file in place at that instant can be read half-written, and what it writes afterwards is lost to the atomic replacement; a `read` followed by a retry would have run seconds later. The same holds for a path swapped for a link to another file between resolution and the second match. Both need a concurrent writer inside the tool call, which the in-process lock never covered ([provider limitation](../fs-local/README.md#known-limitations-and-deferred-work)).
- **No timeout surface** — `read`/`write`/`edit` take no timeout argument and declare no `timeout-policy` budget; cancellation rides `exec.signal` only ([provider rationale](../README.md#no-timeouts-on-file-io)).
