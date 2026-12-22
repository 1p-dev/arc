---
date: 2026-11-12
kind: decision
tags: [providers, credentials, catalogue, embeddings, web-search, voice, decision-models, memory-search, fold, notifications]
topic: One provider connection and one key for every kind of model a provider offers; the operator's rulings, what the audit found is separate today, and where the plan is
---

# One provider connection: the rulings, the audit and the plan (2026-11-12)

The trigger: on the dev host, Gemini embeddings failed with the provider's invalid-key error while the Google chat provider worked on the operator's key. The same day Perplexity had been added as a chat provider (catalogue file, logo, connect card) and then a second time as a memory-search embedding provider. No product code changed in this session: it produced an audit and a plan.

The plan: an internal plan, with the audit (`sections/01-the-audit.md`), the target (`sections/02-the-target.md`), re-adding (`sections/03-re-adding-providers.md`), the evidence file by file (`details/audit-evidence-2026-11-12.md`) and a brief for each phase (`details/phase-briefs.md`). Its decisions are in `decisions/2026-nov/general.md`, and each phase is a task in an internal plan and `ACTIVE.md`.

## The operator's rulings

- "yes, providers are providers, we dont want multiple ways of doing this... is anything else disjointed like that?"
- "if you add a provider it should add whatever models it supports, like embedders or llms, or decision models.."
- "can we do this properly?"
- "dont worry too much about migration, people can simply re-add the providers"
- On telling operators: "what update note? we dont have that mechanism - maybe a notification that explains it somewhere, basically starts an agent to tell them to check if they click the noti"

What they mean for anyone building here:

- One provider is one connection and one key: a providers-store row, the key in the Vault behind an account in the credential store, the endpoint from `KNOWN_PROVIDERS`, the models from the provider's catalogue file. Connecting it makes every kind of model in that file available.
- No part keeps a key setting, an environment key, a key store or a provider list of its own. A part's settings hold a choice of provider and model, never a key or an endpoint.
- No automatic migration, and no reading of an old location as a fallback. Operators add a provider again once, and the old settings are retired.
- A part with no provider says so plainly, as a value its caller reads, and does not crash.
- Operators are told by a bell notification whose click starts an agent chat. The agent's instructions are a skill.

## What the audit found (read at 11b7413ddb; the judge at 9e9d1006a3)

Already on the one connection, through `resolveApiKeyForProvider` in `runtime/src/agents/model-auth.ts` and the router: chat, image generation, image, document, audio and video understanding, the decision models' keys (`runtime/src/judge/service.ts`), and every helper job (titles, search ranking, compaction, the Flowdown compiler and lint, cron, Auto).

The connection's key by default, with a second path beside it: memory-search embeddings. `runtime/src/memory/embeddings-remote-client.ts` and `embeddings-gemini.ts` read `agents.*.memorySearch.remote.apiKey` first and the connection otherwise; the Gemini path also rotates across environment key lists (`runtime/src/agents/live-auth-keys.ts`) until the Vault cutover; the provider list is written out three times (`MEMORY_REMOTE_EMBEDDING_PROVIDERS` in `runtime/src/memory/embedding-catalogue.ts`, the id union in `embeddings.ts`, and the config schema's unions).

Fully separate:

- Web search, all but Kimi: each plugin reads its own key setting and then an environment variable and never the connection, even with Google, xAI or Perplexity connected. No page takes the key. `models.purposes` reports `no-key` and the page says "Connected, but web search needs its own key". Kimi (`runtime/extensions/moonshot/src/kimi-web-search-provider.ts`) reads the connected Moonshot account first and is the pattern.
- Live-call voice and `audio_say`: the voice key store in `runtime/src/voice/credentials.ts` (its own files, bindings and Vault items, its own dialog). The Pipecat voice plan said to reuse the provider accounts; the code does not.
- The older speech settings (`runtime/src/tts/tts.ts`), Talk (`runtime/src/config/talk.ts`, which also reads the shell's profile files) and the telephony plugin: a key setting and then the environment.
- Fold's embedder: Fold's own provider table, filled from Fold's environment. Nothing in Player One sets it, and the `FoldClient` methods that could have no caller. On a hosted instance it is the platform's Gemini key, given to the Fold container alone. Fold's language model, by contrast, already goes through the gateway.
- The Gemini CLI harness (a Vault binding named in the acpx plugin's config), the `memory-lancedb` plugin (a required OpenAI key in its own config), and the `openai-whisper-api` and `sag` skills.

Separate by nature: Claude Code and Codex log in from the provider's sign-in account, and OpenCode and Pi keep their own logins. The search indexer calls no model provider.

Two corrections to how the problem was first put:

- Memory search does not have a separate key by default. It uses the connection's key unless its own setting is filled in. What is separate is that setting, the environment key list on the Gemini path, and the provider list.
- The decision models do not have a separate key either. Their adapters are code for each wire format, chosen from a list of provider ids in `runtime/src/judge/judgement-providers.ts`. What the plan changes is that list: the wire becomes data in the provider's catalogue file.

## What the catalogue already holds

A provider file needs no `kind` on each row. Chat rows are in `models`, graded by role, so an image model and a decision model are chat rows with a grade; the `speech`, `transcription`, `realtime` and `embedding` kinds are blocks beside `models` (`MODEL_KINDS` in `runtime/src/catalog/catalogue-format.ts`). Embedding rows are in the `embedding` block of the Google, OpenAI, Mistral, Voyage and Perplexity files. Decision rows are chat rows graded `judgement` in the TypeSafe, OpenAI, Vercel AI Gateway, OpenRouter and Google files. The plan adds a decisions wire on the provider file, a `search` block for a search product that runs no chat model, and a connect card for each provider that has a file and no chat models (Voyage, ElevenLabs, Deepgram, Groq).

## The notification already exists

`notifyOpenChat` in `runtime/src/channels/operator/registry.ts` raises a bell line with a button, kept until clicked or dismissed, whose click opens a fresh chat with the main agent and sends a prompt as its first message. It takes a `dedupeKey`. The resource watcher's "Reduce load" and "Free disk space" buttons use it. Nothing needs adding for a click to start an agent chat.

The update walkthrough is a different mechanism and does exist: a release note for the main agent under `runtime/assets/version-updates/`, read through the `main-update` skill behind a full-page "Required update" (4.0.25 ships one). The operator ruled for the bell notice, so the plan does not use the walkthrough.

## Traps a builder will meet

- The config schema is strict, so a retired key left in an existing `1p.json` refuses the boot unless the config's retired-key rules remove it on load (`runtime/src/config/legacy.rules.ts`, as `agents.defaults.compaction.memoryFlush` was).
- `resolveApiKeyForProvider` falls back to the environment and to an inline config key whenever the Vault has not cut over, so a part that calls it plainly still has a second key source on those installs.
- `GOOGLE_API_KEY` and `GROQ_API_KEY` are the platform's and are refused as provider keys (`runtime/src/vault/platform-credential-env.ts`); `GEMINI_API_KEY` is the operator's environment name.
- Memory search's "auto" order decides which embedding model an install is on, and a change of model embeds everything again. Any new provider goes after the existing four.
- The main checkout was 14 commits behind `origin/main` during the audit. Only the judge and the catalogue differed.

## Not known

- The cause of the dev host's failure. It may be memory search's own key setting or environment list, or Fold's embedder. Another session is diagnosing it.
- Two questions wait on the operator in the plan's decisions: whose key Fold embeds with on a hosted instance, and whether a provider key in the environment stays importable with one click.

## Curation follow-up

No concept was edited. Obvious related nodes: an internal note (its rules on connections now reach every part, not only chat), `engram/concepts/projects/judgement-models.md`, `engram/concepts/projects/operator-channel.md`, an internal note (the no-migration ruling here is narrower and newer, for provider keys), `engram/inbox/2026-11-12-perplexity-embeddings.md` and `dev-skills/provider-onboarding/SKILL.md` (its step for per-surface defaults and `webSearchEnvVars` changes as the phases land).

This was a focused capture during active work, not a complete memory reconciliation. The listed files are only the obvious affected nodes; a later Sleep or inbox-processing run may find other affected concepts, decisions, problems, events, or optional recent-history pointers through its normal Fold-first reconciliation.
