---
name: image-generation
description: "How to generate images here with the image_generate tool (and native model output): picking a provider, connecting a provider's key via the `providers` tool (NEVER env/config), the per-provider capability quirks (OpenAI takes size NOT aspectRatio; Google/xai/fal/OpenRouter take aspectRatio + resolution; with no model pinned the tool auto-picks a connected provider that supports your parameters), and the action=\"list\" recovery move. Use whenever asked to generate, draw, make, edit, or compose an image from a prompt."
metadata:
  {"openclaw": {"emoji": "🖼️", "always": true}}
tier: deferred
---

# Image Generation

Two ways to produce an image. The **`image_generate` tool is the reliable workhorse** — it works whenever any image provider is keyed, regardless of your chat model. Native model output is a fast-path that only works when your *current* model genuinely emits images.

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

**Default to `image_generate` with `action="list"`.** It returns the image providers present, each with its default model, **whether it's configured with a key**, and the controls you can pass (sizes, aspect ratios, resolutions, edit + max refs). Usually all you need.

For richer catalogue detail (release date, cost tier, descriptions), the `models` tool with `capabilities: ["image"]` lists image-capable models. Reach for it only when `action="list"` isn't enough.

## Connecting a provider — use the `providers` tool, NEVER env/config

A provider marked **`needs key configuration`** (or one that isn't listed) needs a key. To add one:

1. Ask the user for the key in a secure `user_prompt` secret field. It returns a native vault reference; the raw key never enters chat.
2. Call **`providers` with `action=connect`, `provider=<id>`** (id from `providers action=available`) and that native reference as `credentialRef`. The trusted tool validates and links it server-side, writes the reference into auth-profiles and applies **LIVE**.
3. Verify with `image_generate action="list"` or a generation. The native reference is reusable during setup and is not auto-consumed. These trusted server-side actions do not open an agent broker session.

- **NEVER** write a provider's key into `env` / config via `site_admin update_config`, and **NEVER restart the gateway** to pick up a key. The `providers` tool applies immediately. Existing deployment ENV keys are legacy migration inputs, not a storage path for new credentials.
- OAuth / subscription providers (browser sign-in) can't be connected from chat — tell the user to use **Settings → Providers**.
- The persistent **default** model is `agents.defaults.imageGenerationModel.primary` (the user picks it in **Settings → Image Models**). With nothing pinned, the tool auto-picks a **connected provider that supports your parameters** — a configured default that has no usable key (or can't take your `aspectRatio`/`size`/`resolution`) is routed around, and the substitution shows up in the result's `selection`/`attempts` details.

## A service we have no built-in for — adapter-bound, read this

Image generation is **adapter-bound**: it dispatches only to providers with a registered adapter — **google, openai, fal, xai, openrouter**. Don't promise to "connect" an arbitrary service for *images* the way you can for chat — most custom connections are chat-only.

The ONE exception is a service that speaks the **OpenAI Images API** (`POST /v1/images/generations`, `b64_json`). Connect it with the `providers` tool as a custom endpoint (`name` + `baseUrl` + key).

**For a custom provider, START with `action="list"`.** Unlike the built-ins (whose models are known), a custom connection's models are discovered live: `action="list"` calls `GET {baseUrl}/models` and shows that connection's **image-capable models**, so you pick a real id instead of guessing. Then generate with `model: "<connection>/<model-id>"`. A newly connected or securely converted account uses its vault reference without ENV or inline fallback. An existing legacy account keeps its old source until checked conversion.

**Just connected a provider and a list/generate still doesn't see it?** The `providers` tool now flushes caches on connect/disconnect, so it should appear right away. If the `image_generate` tool you already loaded THIS turn still says "not configured" (it captured its config at turn start), just retry on the next turn (or run `oc_flush_model_caches`) — it's a cache/turn lag, not a broken connection or a bad key. **Tell the two failures apart:** "not configured" right after connecting = this cache/turn lag; **"API key not valid" / 401 = a genuinely wrong key** (a flush won't help — get a correct one; Google keys start with `AIza`, OpenAI with `sk-`).

Its limits: OpenAI Images shape **only** — `size` works, `aspectRatio` / `resolution` and editing do not. Bespoke APIs (Google's `:generateContent`, fal's model-path API, OpenRouter's chat-modality images) are **not** covered by the generic adapter — they need their own.

## The gotchas that actually bite — this is why the skill exists

- **`configured with key` means a key is PRESENT, not VALID.** `action="list"` marks each built-in `configured with key` when its vault-backed profile, OAuth account or legacy-compatible source is present. Pin a `model:` only from a configured provider, or omit `model` to auto-pick one. If generation then fails with **"API key not valid"** (or 401/403), ask for a correct key, reconnect through `providers` and verify it. Do not loop on the same bad key.
- **Geometry differs by provider. Do not send `aspectRatio` to a pinned OpenAI model.** OpenAI takes `size` only and *rejects* `aspectRatio` ("openai generate does not support aspectRatio overrides"). Google, xai, fal and OpenRouter take `aspectRatio` + `resolution`. With **no `model` pinned** you can just pass the parameters you want — the tool selects a connected provider that supports them. Unsure → `action="list"` first, or `size` for OpenAI and `aspectRatio` elsewhere.
- **OpenAI image gen needs an OpenAI API key — Codex / ChatGPT OAuth does NOT grant it.** If a pinned `openai/*` fails with "No API key found for provider openai" even though OpenAI chat works, connect an OpenAI key via the `providers` tool. Never assume OpenAI images work just because OpenAI chat does. (Unpinned calls skip unkeyed providers automatically, so this mainly bites when you pin `openai/*` yourself.)
- **`action="list"` is the discovery + recovery move.** Which providers are present, their default model, connection status, and per-provider capabilities. Run it when unsure, and the moment a call fails.
- **Never loop on a failing provider.** Not configured / invalid key → switch to a configured one (from the list), connect the right key via the `providers` tool, or tell the user — don't retry the same call. If **nothing** is configured, relay the tool's "configure a provider" result and stop.
- **A pinned `model` that fails is REPORTED, not silently swapped.** A bad `model:` returns THAT model's error (e.g. asking for `fal/...` with no fal key errors, rather than quietly serving Google) — and a missing key is reported as the key problem, not as a parameter problem. Relay the error, or pick a different model. Pass `allowFallback: true` to opt into auto-fallback to the configured default (or, when nothing configured is usable, another connected provider).
- **Edit mode** uses `image` / `images` reference inputs. Not every provider edits (OpenAI's adapter does not); max references vary (fal allows 1; Google and OpenRouter allow up to 5 — `action="list"` shows each provider's support). Resolution is inferred from the input image when you don't set it.

## Native model output (fast-path, only when your model truly emits images)

If your *current* chat model natively emits images — Gemini image models, or OpenAI image-capable models **only when an OpenAI key is connected** — generate inline with no tool call; it's saved automatically. Claude and other text-only models do **not** emit images: use the tool. When unsure, use the tool — it always works when a provider is keyed.

Never substitute ASCII art, SVG, HTML/canvas, or code for a plain "draw X" request unless the user explicitly asked for that format.
