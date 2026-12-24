# Agent Note: Remove the bundled badge skill

Status: implemented

## Problem

NEO inherited an opt-in skill that told the model how to add a "powered by" attribution badge to a page. The upstream project's tutorial used that badge on its own pages, and the skill existed so that the same attribution could be applied elsewhere from reusable instructions instead of by hand. A dedicated package registered the skill as an immutable provider on `ctx.skills` and carried the badge image; the shipped composition declared its row disabled, so enabling the row was the opt-in.

The badge advertised the upstream project: it linked the upstream repository and carried the upstream vendor's logo. NEO does not ship the tutorial it was made for. The change that deleted the package was the one that cleared the remaining vendor names from the tree, and its message describes the package by exactly that content.

## Decision

The badge skill is deleted with no replacement: its package, the image, the disabled base-bundle row and dependency, and the keyless snapshot that pinned the enabled catalog and the loaded skill body.

The mechanism it used remains. `@neo/skill` still accepts dedicated packaged providers that contribute immutable skills without filesystem discovery. The badge provider registered at the bundled rank, below project, custom, and user filesystem sources, so that a user-owned skill of the same name won; that rank is still what the filesystem provider gives its bundled root. No shipped composition declares such a provider today; the [skill system decision](../feature/2026-07-05-skill-system.md) owns that mechanism.

The Web preset end-to-end test had used the badge as its host-layer skill. It now enables the host filesystem provider over a temporary deployment root that holds one `deployment-proof` skill and asserts the same layering.

## Alternatives considered

**Keep the package with its row disabled.** This was the shipped state until the removal: the skill reached no model unless a deployment enabled the row. The package still kept the vendor's logo and the upstream link in the tree, which is what that change was clearing.

**Serve the skill's files through the filesystem provider.** The upstream project rejected this when it built the skill, because discovery, parsing, and watching add lifecycle machinery that one immutable skill does not need. It is the route the replacement test fixture takes.

## Consequences

The model can no longer load instructions for the attribution badge, and no shipped package demonstrates a packaged skill provider. The registry keeps the packaged-provider path without an in-tree user.

A NEO attribution skill would need its own artwork and a destination to link. It can return as a packaged provider or as an ordinary filesystem skill; nothing about the removed package has to come back.

## Verification

`packages/skill/` holds `skill`, `skill-filesystem`, and `tool-skill`. No bundle declares a badge row, and no workspace manifest depends on the deleted package. `apps/cli/tests/web-agent-presets.e2e.ts` carries the `deployment-proof` fixture that replaced the badge.
