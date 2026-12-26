---
name: image-generation
description: "Making a picture with the image_generate tool or native model output: generate, draw, create, edit or compose an image, photo, illustration or artwork from a prompt or from reference images. Covers which image models are available (action list), connecting an image provider's API key through the providers tool, OpenAI key versus ChatGPT-plan images, size versus aspect ratio and resolution per provider, and missing or invalid key errors. Higgsfield photoreal assets are video-production-router."
metadata:
  {"player-one": {"emoji": "🖼️", "always": true, "tools": ["image_generate"]}}
tier: deferred
---

# Image Generation

Two ways to produce an image. The **`image_generate` tool is the reliable workhorse** — it works whenever any image provider is connected, regardless of your chat model. Native model output is a fast-path that only works when your *current* model genuinely emits images.

## `image_generate` — the tool (default to this)

It's progressive-disclosure: `tools_load` it, then call it. Parameters:

- `prompt` (required) — what to generate.
- `model` — `provider/model` override, e.g. `google/gemini-3-pro-image`, `openai/gpt-image-1`, `fal/fal-ai/flux/dev`. Split on the **first** `/`: before it is the provider, everything after is the model id — which can itself contain slashes. fal's model id is `fal-ai/flux/dev`, so the full ref is `fal/fal-ai/flux/dev` (not `fal/flux`, and not a colon). `action="list"` shows each provider's exact default model id to copy.
- `size` — `1024x1024`, `1536x1024`, `1024x1536`, …
- `aspectRatio` — `16:9`, `9:16`, `3:2`, …
- `resolution` — `1K` / `2K` / `4K`.
- `count` — 1–4.
- `image` / `images` — reference image(s) for **edit** mode.
- `action: "list"` — inspect providers, each one's default model, its **connection status**, and its capabilities.

Generated images **auto-deliver** as workspace media paths (chat-attachments). You don't save or attach anything yourself.

When you tell the user what made the image, **name the model in plain language** — e.g. "Google's Gemini Flash image model", "FLUX.1 on fal", "OpenAI's gpt-image-1" — not the raw `provider/model` id.

## What image models can I use here?

**Default to `image_generate` with `action="list"`.** It returns the image providers present, each with its default model, **whether it's connected**, and the controls you can pass (sizes, aspect ratios, resolutions, edit + max refs). Usually all you need.

For richer catalogue detail (release date, grades, descriptions), the `models` tool with `capabilities: ["image"]` lists image-capable models. Reach for it only when `action="list"` isn't enough.

## Connecting a provider — use the `providers` tool, NEVER env/config

A provider marked **`not connected`** (or one that isn't listed) needs connecting: its connection on the Accounts page is the only place its key comes from. A key in the environment or the config is never used. To add one:

1. Ask the user for the key in a `secret` field in a `form` card. The answer carries a native vault reference; the raw key never enters chat.
2. Call **`providers` with `action=connect`, `provider=<id>`** (id from `providers action=available`) and that native reference as `credentialRef`. The trusted tool validates and links it server-side, writes the reference into auth-profiles and applies **LIVE**.
3. Verify with `image_generate action="list"` or a generation. A new key's uses that can bill (Making images on an API key is Pay per use) start off until the operator confirms the last step of adding it, on the account's row on the Accounts page: until then the list does not pick it by itself, but a call that names its model (`model: "<provider>/<model>"`) is a choice on purpose and runs on it. Tell the operator, and link the page. The native reference is reusable during setup and is not auto-consumed. These trusted server-side actions do not open an agent broker session.

- **NEVER** write a provider's key into `env` / config via `site_admin update_config`, and **NEVER restart the runtime** to pick up a key. The `providers` tool applies immediately. A key only in the deployment's environment is never used to generate; the Accounts page offers chat providers' environment keys for one-click import, which is the operator connecting them.
- OAuth / subscription providers (browser sign-in) can't be connected from chat — tell the user to use **Admin → Accounts & Pools**.
- The **order** is the Making images list on **Admin → Routing & Models → Other Uses → Images**: one list with a line across it, the same whichever chat model is in use. The rows above the line are used automatically, in order, and the next serves when one fails; the rows below are used only when picked, and are never chosen by themselves. An OpenAI key added beside a ChatGPT sign-in that makes images starts below the line, so the sign-in's plan serves first and the key never bills by itself. With nothing pinned, the tool takes the first row above the line that can serve and **supports your parameters**; the choice shows up in the result's `selection`/`attempts` details. Naming any row's model in the call still works, and only that model is tried. A retry after a refused prompt stays above the line. Moving a row up, or switching an account on for Making images, is the operator's: it can bill.
- **The selected model is never silently swapped over parameters.** If the first model of the operator's list (or your pinned one) is connected but cannot take your `aspectRatio`/`size`/`resolution`, the call **FAILS** naming that model — it is NOT re-sent to some other provider. That is deliberate: a user who chose GPT and quietly kept receiving Gemini has no way to notice, and it bills a different account. On that error the default move is to **retry WITHOUT the offending parameter** — the user chose the model, they almost never chose the aspect ratio you added. Switching to a provider that takes the parameter is the *wrong* reflex: it silently takes them off the model they picked, which is the exact failure this error exists to prevent. Only use another model when the user specifically wants that geometry, and then **say which model you used instead and why**, or ask them first. A listed model whose provider is **not connected** is different — it cannot serve at all, so that one is still routed around. The list's next rows still serve too; only OUR substitutions are blocked.

## A service we have no built-in for — adapter-bound, read this

Image generation is **adapter-bound**: it dispatches only to providers with a registered adapter — **google, openai, openai-codex, fal, xai, openrouter**. Don't promise to "connect" an arbitrary service for *images* the way you can for chat — most custom connections are chat-only.

The ONE exception is a service that speaks the **OpenAI Images API** (`POST /v1/images/generations`, `b64_json`). Connect it with the `providers` tool as a custom endpoint (`name` + `baseUrl` + key).

**For a custom provider, START with `action="list"`.** Unlike the built-ins (whose models are known), a custom connection's models are discovered live: `action="list"` calls `GET {baseUrl}/models` and shows that connection's **image-capable models**, so you pick a real id instead of guessing. Then generate with `model: "<connection>/<model-id>"`. The connection's own key and endpoint are used, and nothing else: there is no separate image endpoint setting (the old `imageBaseUrl` was retired), so a service whose image API lives at a different base URL is a custom connection made with that base URL.

**Just connected a provider and a list/generate still doesn't see it?** The `providers` tool now flushes caches on connect/disconnect, so it should appear right away. If the `image_generate` tool you already loaded THIS turn still says "not configured" (it captured its config at turn start), just retry on the next turn (or run `oc_flush_model_caches`) — it's a cache/turn lag, not a broken connection or a bad key. **Tell the two failures apart:** "not configured" right after connecting = this cache/turn lag; **"API key not valid" / 401 = a genuinely wrong key** (a flush won't help — get a correct one; Google keys start with `AIza`, OpenAI with `sk-`).

Its limits: OpenAI Images shape **only** — `size` works, `aspectRatio` / `resolution` and editing do not. Bespoke APIs (Google's `:generateContent`, fal's model-path API, OpenRouter's chat-modality images) are **not** covered by the generic adapter — they need their own.

## The gotchas that actually bite — this is why the skill exists

- **`connected` means a key is PRESENT, not VALID.** `action="list"` marks each built-in `connected` when its connection can serve: an API-key account on the Accounts page (for `openai-codex`, the ChatGPT sign-in). Pin a `model:` only from a connected provider, or omit `model` to auto-pick one. If generation then fails with **"API key not valid"** (or 401/403), ask for a correct key, reconnect through `providers` and verify it. Do not loop on the same bad key.
- **Geometry differs by provider, and sending the wrong one now FAILS the call rather than moving provider.** OpenAI takes `size` only and rejects `aspectRatio` ("openai generate does not support aspectRatio overrides"). `openai-codex` takes none of the three. Google, xai, fal and OpenRouter take `aspectRatio` + `resolution`. **Only send geometry the user actually asked for** — an `aspectRatio` you added by habit can knock out the model they chose. With nothing pinned the tool still picks a provider that supports what you passed. Unsure → `action="list"` first, or `size` for OpenAI, nothing for `openai-codex`, `aspectRatio` elsewhere.
- **`openai/*` images need an OpenAI API key; a ChatGPT subscription serves `openai-codex/*` instead.** These are two different providers on one account, billed differently. `openai/gpt-image-1` spends **API credits** and needs a key — a Codex / ChatGPT OAuth login does NOT grant it, so a pinned `openai/*` still fails with "OpenAI is not connected" (or, with only a sign-in on OpenAI, that it needs an API key) even when chat works. `openai-codex/gpt-image-2` spends the connected **ChatGPT plan's quota** through the same OAuth login used for chat, with no key at all. If the user has ChatGPT connected and wants images "on their subscription", that is `openai-codex/gpt-image-2`. (Unpinned calls skip providers that are not connected, so the trap mainly bites when you pin `openai/*` yourself.)
- **`openai-codex/gpt-image-2` takes NO geometry at all.** The ChatGPT surface ignores `size`, `aspectRatio` and `resolution` and always returns a fixed square at its own quality — so the adapter declares them unsupported, and **sending any of them excludes this provider from the request**. Ask for a plain generation and it serves; ask for `16:9` and it cannot. It DOES support reference-image edits (up to 5). Image turns also burn ChatGPT plan quota several times faster than text turns.
- **`action="list"` is the discovery + recovery move.** Which providers are present, their default model, connection status, and per-provider capabilities. Run it when unsure, and the moment a call fails.
- **Never loop on a failing provider.** Not connected / invalid key → switch to a connected one (from the list), connect the right key via the `providers` tool, or tell the user — don't retry the same call. If **nothing** is connected, relay the tool's "configure a provider" result and stop.
- **A pinned `model` that fails is REPORTED, not silently swapped.** A bad `model:` returns THAT model's error (e.g. asking for `fal/...` with fal not connected says "fal is not connected", rather than quietly serving Google) — and a missing connection is reported as that, not as a parameter problem. Relay the error, or pick a different model. Pass `allowFallback: true` to opt into falling back to the Making images list when your pinned model fails.
- **Reference images must be REAL filesystem paths — `workspace://` links are rejected here.** Unlike the image/pdf *analysis* tools, `image_generate` reads reference images straight off disk. A `workspace://<id>/media/generated/pic.png` link has to be converted first: the part after the workspace id is relative to that workspace's directory. A path `image_generate` printed is usable as a reference image inside that same turn only: once the reply is written the file lives under the workspace's `media/generated/` with the same filename, so take the path from the chat-attachments entry and make it absolute against the workspace directory.
- **Edit mode** uses `image` / `images` reference inputs. Not every provider edits (OpenAI's adapter does not); max references vary (fal allows 1; Google, OpenRouter and xAI allow up to 5 — `action="list"` shows each provider's support). Resolution is inferred from the input image when you don't set it.

## Native model output (fast-path, only when your model truly emits images)

If your *current* chat model natively emits images — Gemini image models, or OpenAI image-capable models **only when an OpenAI key is connected** — generate inline with no tool call; it's saved automatically. Claude and other text-only models do **not** emit images: use the tool. When unsure, use the tool — it always works when a provider is connected.

Never substitute ASCII art, SVG, HTML/canvas, or code for a plain "draw X" request unless the user explicitly asked for that format.
