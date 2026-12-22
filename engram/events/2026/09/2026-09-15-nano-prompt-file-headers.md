# Force-loaded nano skills are named files again, with a rule between them (2026-09-15)

Operator report: "the nano prompts dont seem to be showing headers (file names) in the base prompt - they also need seperators so the agents can see the boundaries etc - each individual file".

## What was wrong

`buildForceLoadedSection` (`runtime/src/agents/prompt/skills-sections.ts`) concatenated every force-loaded skill body with a single blank line and nothing else. For main that is 24 files -- the whole nano kit -- run together in the shared prompt prefix with no name and no boundary. The bootstrap block next to it named its files under `## <filename>` but also had no rule between them.

That render was deliberate, decided late on 2026-04-16 (an internal note, an internal note): per-skill `### <name>` headers and the `## Force-loaded Skills` wrapper were stripped so a sandbox kernel would read as system prompt rather than as "a skill the agent was given". The same day's event log records the cost and the mitigation: short nano skills bled into their neighbours, so every nano/sandbox skill was required to open with an `# <Section>` H1. That rule depends on every author remembering it, and it has already decayed -- `nano-agent-security` and `nano-misc` open with prose today, so in the live prompt they had no boundary at all.

## What changed

One owner for the shape: `runtime/src/agents/prompt/file-blocks.ts` exports `renderPromptFileBlock` (`## <label>` + blank line + content) and `joinPromptFileBlocks` (`---` between non-empty blocks, so rules always equal files minus one).

Three assemblers now render through it:

- force-loaded skills, labelled `<skill>/SKILL.md` (never the absolute path -- the block is a prompt-prefix cache key and a host path differs between k8s and bare metal for identical content),
- the bootstrap block (`## <filename>` kept, rule added),
- the three instruction scopes (headings kept, rule added).

Naming the file is not the same as framing it as a skill, so the sandbox-kernel authority argument survives: the header says which file this is; the body still reads as prompt material.

Cost, measured on the shipped assets with the product's own chars/4 estimator: main's 24 force-loaded files 18,889 -> 19,095 tokens (+206, +1.1%); a worker's 20 files +171; the sandbox kernel's 6 files +48.

Left alone: the legacy native renderer in `runtime/src/agents/system-prompt.ts` (`# Project Context`), which joins with `lines.filter(Boolean)` and so strips every blank line -- a `---` there would land directly under the preceding text and parse as a setext H2. It is unreachable for tenants because `readPromptConfig` coerces every mode to `custom` and the builder hook's `systemPrompt` replaces it.

Caveat for whoever counts boundaries in a real capture: a skill body may legitimately contain its own `---` (`nano-boundaries` does). The header is the reliable file marker; the rule is the visual break.

Tests: `platform-tests/unit/prompt-file-blocks.test.ts` (names and counts, no whole-prompt snapshot) plus one case in `platform-tests/unit/agent-instructions-prompt.test.ts`.

The 2026-04-16 decision docs still state the old render as current and should be updated to record this reversal.
