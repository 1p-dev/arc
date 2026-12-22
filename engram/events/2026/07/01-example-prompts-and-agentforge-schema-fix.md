# example-prompts synthesised at forge time + the AgentForgeInput schema-split fix (2026-07-01)

Two linked changes to the forge. Continues an internal note.

## 1. Bug fix — AgentForgeInput fields orphaned into ForgePackOpenInput

`plugin/src/tool-schemas.ts`. Commit `e6dedd82` (forge_pack_open) opened the new
`ForgePackOpenInput` literal one field too early, so every `AgentForgeInput` field
after `synthesisedDir` — id/title/domain/description/roleBody/skills/sandbox/emoji/
owner/knowledge/**ownerProfile** — got captured by `ForgePackOpenInput`. Net: the
`agent_forge` tool exposed only `{name, pack, synthesisedDir}` to the model. This is
the REAL cause of "owner-seed never fires from the conversational forge" — main
couldn't pass ownerProfile because it wasn't in the schema (it was NOT LLM
non-adherence; earlier note corrected). Fixed in `7b12e919`: all fields back on
`AgentForgeInput`, `ForgePackOpenInput` is `packId`-only.

**Lesson (durable):** a mis-scoped `}` in a JSON-schema object literal strands fields
with ZERO compile error — esbuild strips types and the object is still valid JS, so
`tsc`/build stay green. When a tool "ignores" a documented param, introspect the tool
SCHEMA before blaming the model. Guard idea: a unit test asserting each tool's
`Input.properties` keys match the destructured params in its `execute`.

## 2. Feature — example-prompts.md synthesised for new agents

The chat-home starter prompts (rotating suggestions under the composer) come from
`example-prompts.md` in the agent's workspace root. Resolution order lives in
`runtime/src/agents/example-prompts.ts` `resolveExamplePrompts`: (1) the agent's own
`example-prompts.md` → (2) main's `default-example-prompts.md` → (3) builtins. UI is
`ui/src/components/chat-home/ExamplePromptBox.tsx` via RPC `agent.examplePrompts`.
Before this, NO forged agent got its own file — all fell back to main's generic set.

Now the forge seeds it, exactly mirroring the `welcome-pek.md` flow:
- `AgentSpec.examplePrompts?: string[]` carries agent-composed starters.
- `applyPackToAgent` **step 10** writes `<workspace>/example-prompts.md`: `draft.example
  Prompts` wins (joined by blank lines — the paragraph format the parser expects), else
  copies a pack-root `example-prompts.md` (`dirname(packSkillsDir)/example-prompts.md`,
  works for bundled + synthesised since `materialisePack` returns `<root>/skills`).
  Returns `examplePromptsWritten` on `ApplyPackResult`.
- `agent_forge` tool + `AgentForgeInput` schema expose `examplePrompts`; result carries
  `examplePromptsWritten`.
- Skills: `synthesise-peks` instructs the composer to author `example-prompts.md` (5-10,
  pack root) alongside welcome-pek; `create-agent` tells main to pass `examplePrompts`
  on the craft path.
- Pack file name (for pack authors): **`example-prompts.md` at the pack root** (sibling
  of ROLE.md/skills.yaml/welcome-pek.md). One prompt per blank-line paragraph; leading
  `#` heading or `<!-- -->` comment is ignored. No template.yaml key — picked up by
  filename like welcome-pek.md. Exemplar: `plugin/templates/packs/travel-agent/example-prompts.md`.

**No gateway or UI change needed** — the runtime already reads the agent's own file
first and the UI already renders per-agent. Feature commit `d04f445d`.

## Live-verified on dev-host (plugin d16965c0 → 7005a558)

All PASS: (A) realistic main→agent_forge with ownerProfile now writes "## About the
owner" (David) — the schema fix closes the owner-seed gap on the REAL path; (B) forge
from travel-agent → workspace `example-prompts.md`, and `agent.examplePrompts` RPC
returns `source:"agent"` with the pack's 8 travel starters (not main's default); (C)
`examplePrompts:[...]` on a craft spec seeds the file (`source:"agent"`); (precedence)
pack + spec together → spec wins. Ground truth = the workspace file + the RPC `source`
field (`agent` vs `default`), not the RPC echo.

## Adversarial review (8-agent workflow) — 3 confirmed, all consistency-only

No functional bug in the shipped feature. Confirmed (medium): forge.commit +
createFromTemplate RPC responses omitted `examplePromptsWritten` (the tool surfaced it)
→ **fixed in `7005a558`**. DEFERRED follow-up: `AgentTemplate`/`loadPack`
(`plugin/src/template-registry.ts`) doesn't read `example-prompts.md`, so the Forge
**gallery PREVIEW card** can't show a pack's starters before commit. Creation is
unaffected (apply-pack copies from the pack dir on disk at commit — proven by test B),
so this is preview-only polish, not shipped. Do it if the gallery should preview
prompts: add `examplePrompts?: string[]` to AgentTemplate, parse `<dir>/example-prompts.md`
in loadPack, and (optionally) render it on the gallery card. Refuted claims: "PICK
journey never seeds prompts" (it does, via the disk fallback) and "welcome-pek vs
example-prompts inconsistency" (intentional — example-prompts supports spec-override +
all agent types; welcome-pek is pack-only by design).

## Shipped in commits

`7b12e919` (fix), `d04f445d` (feature), `7005a558` (RPC-response consistency). All
plugin-only; deployed + live-verified on dev-host.
