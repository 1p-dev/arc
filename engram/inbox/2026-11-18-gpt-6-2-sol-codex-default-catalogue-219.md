---
date: 2026-11-18
topic: GPT-6.2 Sol becomes OpenAI Codex's default in catalogue revision 219, GPT-6 Sol stays for Business, what moves with a Codex default, and the test that pinned the old one
---

# GPT-6.2 Sol is the Codex default, catalogue revision 219 (2026-11-18)

Model-catalogue lane for 1p ARC. Frank: "swap it now, it's ok", meaning make GPT-6.2 Sol the default on `openai-codex` for everyone. Revision 218 had kept `gpt-6-sol` as the Codex default because OpenAI names Plus, Pro, Enterprise and Edu for GPT-6.2, not ChatGPT Business (an internal note). Frank accepts that risk.

## What 219 does

- `recommended` moves from `gpt-6-sol` to `gpt-6.2-sol` in `openai-codex.jsonc`, with no array reorder. Never Astra.
- GPT-6 Sol is **not superseded**. The runbook says to confirm the successor serves on a plan-gated surface before superseding, and Business is not confirmed: learn.chatgpt.com/docs/models (read 18 Nov) still says "on supported plans and clients", names no Business, and says Enterprise workspaces need the model enabled. It also says new ChatGPT Work chats start on GPT-6.2 Sol, which supports the move. So GPT-6 Sol stays a current row a Business workspace can choose, and every saved choice, route and pin naming it stays. Its copy now calls it "an earlier Sol, kept for plans without GPT-6.2" (not "the Sol before GPT-6.2 Sol": GPT-6.1 Sol came between, on the API).
- News: a new item naming only this change; the 218 item moved byte-for-byte into `newsHistory` (the first use of the "only newest changes" rule).

## Published

- Commit 38b4ff9f20 on main; `models-publish` run 44269552954 (success, 08:44 to 08:46 UTC). models.1p.dev answers revision 219, `news` is the new item, `newsHistory` holds 218, and the Codex file recommends `gpt-6.2-sol` with `gpt-6-sol` still current.
- dev-host took it on its next 30-minute refresh: `[model-catalogue] revision 218 -> 219; changed: openai-codex` at 08:48:29 UTC, with no error after the re-prime. dev-host had restarted at 08:18 UTC and booted on 218, so its refresh was due 30 minutes later.
- Checks: the first sha passed the whole pre-commit set on build-host (gate, compiled copy, lock, format, lint, 39 catalogue suites, the Codex-default and OpenAI extension tests); after the review's fixes every full runner was held by a release battery, so the second sha ran the light set on runner-2 (gate, compiled copy, lock, format, lint, the fixed contract test and the lock test).

## What moves with a Codex default (nothing names an id in code)

Everything that reads the recommended row:

- the router's Codex flagship (`flagshipForProvider`): the implicit default chain, and the model an unknown Codex pin is repaired to at boot (`catalog/model-routing-check.ts`);
- the codex harness's catalogue default (`agents/harness-model.ts`, through `curatedModelsForRole("coding")`, which puts the recommended row first);
- the Codex image host model (`extensions/openai/codex-image-generation-provider.ts`, `resolveHostModel` reads `openaiCodexDefaultModelRef()`);
- Codex image description (`media-understanding/defaults.ts`, since Codex has no `image-description` defaultFor);
- the model Codex setup offers (`openai-codex-provider.ts` `defaultModel`), the chat model the account-use terms name, and the missing-key hint.

## What a Business workspace sees, if OpenAI does not serve it GPT-6.2

- GPT-6 Sol is still listed and choosable; anything already set to it keeps it.
- New chats with no stored order, the codex harness with no `harness:codex` route, and Codex image description go to GPT-6.2 Sol and may be refused. Chat recovers by choosing GPT-6 Sol; the harness by a `harness:codex` route.
- **The Codex image host has no setting**, so ChatGPT-plan image generation fails there until Business is served or the default moves back. A small fix would be for the host to fall back to the next Codex chat row on a model refusal; not done here (it is runtime code and needs a release).

## Lessons

- **Moving a default: grep the tests for the literal ref, not only the symbol.** `plugins/contracts/auth.contract.test.ts` expected `"openai-codex/gpt-6-sol"` as the Codex sign-in's `defaultModel`, against the real catalogue. My first test set (catalogue suites, the files calling `recommendedModelForProvider("codex")`, the harness and OpenAI extension tests) passed without it; the independent review found it. It now reads `realCatalogue.recommended("openai-codex").ref`.
- The released 4.0.36 note says GPT-6 Sol stays the Codex default (`runtime/assets/version-updates/2026/4.0.36.md:157`); after 219 that line is stale, so the next note should say the default moved.
- Not proven live: no Codex turn on GPT-6.2 has succeeded. dev-host's Codex account was at its usage limit on 18 Nov (a probe got 429, and a chat pinned to `openai-codex/gpt-6.2-sol` at 01:32 UTC fell back past GPT-6 Sol to xAI). dev-host's stored routing names `openai-codex/gpt-6-sol` explicitly, so dev-host itself does not move.
- The source gate runs here without dependencies (Node 22.19 strips types): `lock.mjs --write` and `check.mjs --as-of <day> src/catalog/models <dir of the live catalogue>`, the live one downloaded from models.1p.dev/models/ by the index's `providers[].url`.
