---
date: 2026-11-18
topic: GPT-6.2 Astra and Sol refused the reasoning effort "none" that pi-ai writes for a call with no level; the effort contract now sends such a row its lowest rung, and why no catalogue field could do it
---

# "none" lifted to the lowest rung for rows that cannot switch thinking off (2026-11-18)

Urgent fix lane for 1p ARC after roll 127 on dev-host found catalogue 218's GPT-6.2 rows answering 502 on `/proxy/openai/v1/chat/completions` when the caller sent no `reasoning_effort`.

## Cause

- pi-ai's Responses adapter writes `reasoning: {effort: model.thinkingLevelMap?.off ?? "none"}` when a call carries no reasoning level (`openai-responses.js`, the `else if` after the effort branch; Azure the same). Its Chat Completions adapter does the same in OpenRouter's format (`reasoning: {effort: "none"}`). The Codex adapter and plain Chat Completions send nothing without a level, and pi skips the Responses branch for `github-copilot`.
- GPT-6.2 Astra and Sol list low to max with no off, and the API refuses "none": `Unsupported value: 'none' is not supported with the 'gpt-6.2-sol' model. Supported values are: 'low', 'medium', 'high', 'xhigh', and 'max'.` (read on dev-host through `providers.probe`, 02:10Z). GPT-6 Sol takes "none", which is why nothing failed before 218.
- `agents/reasoning-effort-contract.ts` stripped the effort only for rows that list no rung, so a row with rungs and no off got pi's "none".

## Who was hit, and who was not

- Hit: the per-model probe (`providers.probe` on a 6.2 row), the proxy's Chat Completions route with no `reasoning_effort`, and any simple completion that lands on a 6.2 row with no level (a title chain fallback without a level, btw with the chat at off, the helpers). The same rows on OpenCode Zen (Responses) and OpenRouter (its reasoning object) took the same "none".
- Not hit: the account Test (`providers.testAccount` uses the provider's cheapest row, GPT-6 Luna, which takes "none"); titles by need (the cheap pick carries `pickEffort`, low); compaction (`resolveCompactorReasoningLevel` clamps "minimal" to the row's ladder, low); chat turns (the level is resolved and clamped first); the judge (the Decisions wires send no reasoning effort).

## Why there was no catalogue mitigation

The row format has no field that reaches pi-ai's `thinkingLevelMap` (`toRegistryModels` does not project one), so no row field turns a no-level call into a supported level. The only data lever was `levels: ["adaptive"]`, which strips the effort on every path from 4.0.10: it would have removed the effort control from every 6.2 chat (which worked, at high) and said something false about the model. Moving `recommended` back to GPT-6 Sol would revert an operator ruling and leave pinned and proxied 6.2 calls failing. So no revision was published; the fix is code.

## The fix (643a26f780, tests 274c6547f5)

- `effortInPlaceOfNone(model)`: for a curated row on an OpenAI-shaped API whose levels list rungs and no off, `clampEffortLevel("off", spec)`, its lowest rung. `withReasoningEffortContract` rewrites `reasoning_effort` or `reasoning.effort` of "none" to it, before and after the upstream `onPayload`, so every registry stream and the proxy's fixed transports get it. The Responses forward route (`upstreamResponsesBody`) applies it to a caller's own "none" too, as the runbook's "refusals fail closed" says.
- One `evt=effort-none-lifted model=<ref> level=<rung>` info line per model per process (`agents/reasoning-effort`).
- Rows it changes on the wire (the review's count): OpenAI and Zen GPT-6.2 Sol and Astra, xAI grok-4.7 (Responses, low to xhigh), Perplexity's Kimi K3, GLM 5.3 and 5.3 Flash, and the 11 OpenRouter rows without off (its EFFORT header: off only where "none" is among `supported_efforts`). Venice, Vercel, Codex and Copilot are unchanged.
- Tests: `reasoning-effort-contract.test.ts` on the fixture's `effort-responses-always-on` row (provider Test, proxy, simple completion, chat turn with no level, compaction's request, a layer writing "none" late, the forward route, the level a turn asked for kept, a row with off keeping "none"), and a sweep of every shipped Responses, Azure and Chat Completions row without off on the provider Test and the proxy (171 tests).

## Live proof on dev-host (274c6547f5, deployed 02:24Z)

- `providers.probe` on `openai/gpt-6.2-sol` and `openai/gpt-6.2-astra`: ok (1.4 s, 1.2 s); before the deploy, Sol answered the 400 above.
- `/proxy/openai/v1/chat/completions` with no `reasoning_effort`, dev-host's OpenAI API account: 200 "pong" on both rows (13 in, 5 out). GPT-6 Sol control: 200.
- `/proxy/openai/v1/responses` with `reasoning.effort: "none"` on 6.2 Sol: 200, and OpenAI's response echoes `effort: "low"`.
- Journal: exactly one `evt=effort-none-lifted` line each for 6.2 Sol and Astra across all the calls.
- `providers.testAccount` for openai: ok on GPT-6 Luna, as before.
- A title after the deploy: a webchat-scoped Pip chat in the test project (`agent:pip:aa:18ae96b8-...`) was titled "Lisbon Neighbourhood Stay Options" (source `auto`) within a minute. It ran on Pip's Anthropic account, not on a 6.2 row: no chat on dev-host runs on the OpenAI API account while the provider order puts the ChatGPT plan first (a 6.2 pin moves to `openai-codex/`, cooling to 10:48Z). The titler's path is the registry's `completeSimple`, the seam `providers.probe` proved above.
- The titler names only `:aa:` (webchat) and voice keys (`isAutoTitleScope`) and waits for 100 words: a test chat keyed `agent:pip:<name>` is never titled, which reads like a broken titler.

## Gotchas

- When checking "the provider Test" on a provider, know which model it sends: the account Test is the cheapest row, the per-model probe is the row you name.
- A catalogue row that lists no off is a statement that "none" is refused on that surface; list off only where the surface takes it.
