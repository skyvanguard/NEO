# Agent Note: a deployment states config for the rows of the presets it mounts

Status: implemented

## Problem

Since sessions are composed from presets, the rows that make an agent (its tools, its compaction, its prompt sections) live in a preset file, and the host composition of a surface that mounts presets keeps its own copies of those rows switched off. A profile's `cordis.patch.yml` patches the host composition. So a patch an operator writes there for `tool-web` or `compaction-basic` lands on a row that is off: it is accepted, it changes nothing, and nothing says so.

That is how it was found. A host whose patch file raised the timeout of `web_fetch` and added guidance to the compaction summary had been running without either, and a tool that needs the path of a program installed on the host had nowhere to be told it. The only layers that reached a preset's rows were the preset file itself, which ships the same to every machine, and a copy of it in the user root, which is a preset of its own under another id and stops following the shipped one the day it is made.

## Decision

**The roster takes `rowConfig`: config keys by row id, laid over that row in every preset it mounts.** A stated key takes the place of the row's own value for it, and every key the machine does not state stays the preset's. What a machine knows about itself (a path, a timeout) holds whichever preset a session runs, so the keys go to every preset that has the row, shipped or locally authored, and a preset without the row is left as it is.

**Laid over, not replaced.** A profile's patch file replaces a row's config whole, which suits one composition its author can read. Over every preset at once it does two wrong things. It erases what the presets say differently about a row: the shipped presets carry `tool-web` with `fetch: true`, except the one that edits compositions, which carries `fetch: false`, and a machine raising a timeout would have switched fetching on there or off everywhere. And it freezes the rest: the machine has to restate the row's other keys, and from then on the preset's own values for them are dead.

**Through the loader's own patches.** The include that reads a preset file already takes a patch list. The roster reads the composition, lays the stated keys over each row's own, and hands the include one patch per row carrying the result. Nothing new touches a mounted tree, a row is reached exactly where the loader's own patches reach (the top level and the rows of a group declared `group: true`), and the stated values are copied for each composition so that no object is shared between two presets' rows.

**The file stays an input.** The rows are patched as read. A preset on a machine that states nothing mounts as it ships, and the authoring RPCs read and write the file without the keys.

**A row that cannot take keys refuses the session.** A group's config is its rows, and a row's config can be a single expression. A stated id naming either fails the mount with a message naming the row; skipping it would be the silence this change is about.

**Not a user setting.** The settings document carries the default preset alone. What every session's rows are told belongs to the composition and its trust, where every other host row is declared, and not to a document a browser can edit.

## Alternatives considered

- **The loader's patch vocabulary, unchanged** (an id-targeted `config` or `disabled`, or an `insert` list, applied to every preset). Implemented first and withdrawn in review. Whole replacement across presets is the fault described above. `insert` added more: a relative plugin name resolved against each preset's directory and not the patch file's, an inserted id could collide with a preset's own, and a row was added to a preset whose point is that it has two.
- **A copy of the preset in the user root with the machine's config.** What the roster offered already. It is a preset of its own under another id: the default has to be switched to it, every shipped preset an operator uses needs its own copy, and each copy stops following the shipped file.
- **Letting a profile's patch for a switched-off host row fall through to the preset row of the same id.** It would have made the stranded patches work as written. It ties the roster to how one app layers its composition, makes a patch mean two things depending on whether the surface mounts presets, and an operator could no longer patch a host row without reaching every session.
- **A settings namespace per plugin.** Each plugin that needs a machine's fact would have to grow one, and a plugin mounted once per preset would register the same namespace more than once.
- **A host-plane service per resource.** Right where the resource has behaviour of its own, as the sandbox and the subprocess runner do. For a path or a timeout it is a package per value.
- **Config keyed by preset id.** Nothing asked for keys aimed at one preset, and leaving alone a preset without the row covers presets that differ. It can be added beside this without changing it.

## Limits

- The keys reach every preset that has the row; they cannot be aimed at one.
- A mistyped row id changes nothing and says nothing, since a row absent from a preset is the ordinary case. A mistyped key is dropped by the row's schema, as one in the preset file is.
- A key stated without a value (left empty, or an expression that resolved to nothing) is not stated. Laid over the row it would have taken the preset's value away and put the schema's default in its place.
- A stated value the row's schema refuses fails the session that first mounts the preset, not the roster's load.
- Keys are laid one level deep. A stated key holding a map takes the place of the row's map for that key.
- An expression under `rowConfig` is resolved once for the roster's own row, in the host composition, and the row receives its value.
- The composition is read twice per mount, once for the row's own keys and once by the include. An edit between the two leaves that mount with the older keys under the stated ones; the roster stamps the file before both, so the next session starts over.
- The launcher composes the roster's row at boot, so a change to `rowConfig` takes a restart.
- A patch a profile's file states for a switched-off host row is still accepted in silence. A warning for it belongs to the profile boot, which knows the row is off, and was not added here.
