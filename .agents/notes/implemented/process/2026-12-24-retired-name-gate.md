# Agent Note: A gate keeps the retired names retired

Status: implemented

## Problem

The repository was renamed to NEO in a series of passes: package scope and prefixes, the command, the home directory, environment variables, CSS custom properties and data attributes, and finally the prose of the active Agent Notes. The [naming contract and rename ledger](../architecture/2026-08-11-repository-naming-contract-and-rename-ledger.md) owns the rules for package and role names.

Each pass ended with a search for what it had missed, and each search was a one-off. Two things showed that a one-off search is not enough.

The searches themselves had a blind spot. `packages/client/runtime/tests/context-provenance.client.spec.ts` holds a NUL byte in a test fixture, so the text search tools treated the file as binary and did not list its lines. Four sample labels with the old package prefix stayed in it through every pass.

The old names also keep arriving. The fork ports upstream changes by hand, and the upstream project still uses its own names. A ported file, a copied test fixture, or a sentence lifted from an older note brings an old spelling back, and nothing after the last pass would notice.

Some old spellings must stay: a compatibility read of data written before the rename, an identifier a third party owns, a persisted event type, the fork's provenance, the sealed note archive. A check that cannot tell those from a regression is either too noisy to keep on or too loose to trust.

## Decision

`pnpm run verify-retired-names` ([scripts/verify-retired-names.ts](../../../../scripts/verify-retired-names.ts)) fails when a tracked file spells a retired name that the allowlist does not account for. It runs inside `pnpm run hygiene`, which is a step of the one CI job, and in the static gate lists of `scripts/run-gates.ts`.

**What it reads.** Every path that `git ls-files` lists, and the content of every tracked file that is valid UTF-8. A NUL byte does not make a file binary to this gate. A file that is not valid UTF-8 has only its path checked. Untracked files are never read.

**What it matches.** Three pattern families, which the gate file lists: the upstream vendor's name in any casing; the three-letter prefix of the old packages, command and environment variables, together with its web-client sibling, in the three casings that were in use; and the old CSS custom-property and data-attribute prefixes. The three-letter family is case-sensitive, and it has no word boundary on its left side. A short list of ordinary word stems in the gate file excuses the few real words that contain the letters.

**What it accepts.** [scripts/retired-names-allowlist.ts](../../../../scripts/retired-names-allowlist.ts) is data only, in two forms. A path entry exempts one file or a whole directory: the licence, the generated third-party notices, the lockfile, the sealed note archive, and the gate with its own test. Vendored source and the dependency patch are held to counts like any other file. A count entry names one file and the exact number of occurrences it keeps, counting those in its own path. Every entry carries a one-line reason, and the reasons describe the old names without spelling them, so the allowlist needs no entry for itself.

**The counts are held to the tree in both directions.** A file with more occurrences than its count fails, and the message lists every occurrence the file holds. A file with fewer fails too, and the message names the count to write. An entry for a file that has none left, a file that is not tracked, a duplicate entry, an entry without a reason, a path entry that matches nothing, and a count entry that a path entry already shadows all fail. The count entries therefore cannot drift into stale permissions. A path entry is held only to matching a tracked file, so one whose files spell no retired name stays until someone deletes it.

**The active Agent Notes are checked like source.** Only `.agents/notes/archived/` is exempt by path, because the archive is hash-sealed. The notes that keep an old spelling have count entries: links whose target is an archived file name, identifiers a third-party catalog owns, one external repository URL, the hook layout that the installer still migrates, one registry name that is still registered, and the one persisted event type that old session logs carry.

## Alternatives considered

**Search by hand at the end of each rename pass.** This is what the passes did. It missed the file with the NUL byte, and it gives no protection once the last pass is over, while upstream ports keep bringing the old names in.

**A word boundary on the left of the three-letter pattern.** It would spare ordinary words without a list. It would also hide the name when it is glued to the letters before it, or when it follows a string escape such as a newline written as two characters, because the escape's letter counts as a word character. The gate's tests pin both shapes. The list of ordinary word stems costs three entries and hides nothing.

**Match the three-letter family in any casing.** Identifiers such as `headSha`, `endsWith` and `CardShell` cross a camelCase boundary and are not the name. Matching them would need a long list of excuses; the three casings that were actually in use are enough.

**Exempt the active Agent Notes by path.** An earlier commit of the change that added the gate carried this exemption while the notes were being renamed, and a later commit of the same change deleted it. A directory exemption cannot tell the occurrences that must stay from a new one, and the notes are prose that later changes quote and copy from.

## Consequences

A retired name that returns fails `hygiene` locally and in CI, with the file, the line and the text around the match. The check costs about one second on the reference host for some 5,300 tracked files.

Keeping an old spelling is now an explicit act: an allowlist entry, an exact count, and a reason a reviewer can reject. Removing one is explicit too, because the count must drop in the same change. A change that renames one allowed occurrence and adds another in the same file keeps the count and passes; the count says how many, not which.

The gate does not see everything:

- A name split across string fragments or stream tokens. A recorded model stream in a web test snapshot split the old name into two tokens, and it was renamed by hand.
- An abbreviation that the patterns do not list. Sample identifiers that shortened the old prefix to two letters were renamed by hand in the same change.
- The content of files that are not valid UTF-8, and anything under a path entry.
- Untracked files, so a generated file is checked only once it is committed.

A real word that trips the gate is added to the stem list in the gate file, never to the allowlist. The list holds only stems that the tree uses.

## Verification

`scripts/verify-retired-names.spec.ts` builds small git repositories and pins the behaviour above: each pattern family in content and in paths, the camelCase and ordinary-word cases, the glued and escaped shapes a left boundary would hide, the NUL-byte file, the non-UTF-8 file, the untracked file, a tracked file missing from the working tree, an unmerged path, exact and prefix path entries, every allowlist defect, and the program's exit code and output on a clean and a failing tree.

`scripts/ci-workflow.spec.ts` asserts that `hygiene` contains the gate, since the CI job has no other step that runs it. `scripts/run-gates.spec.ts` keeps the gate in the `ci-primary`, `ci-static` and `check-all` gate sets.
