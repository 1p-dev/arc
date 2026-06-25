---
name: image-generation
description: "How to generate images here with the image_generate tool (and native model output): picking a provider, the per-provider capability quirks (OpenAI takes size NOT aspectRatio; Google/fal take aspectRatio + resolution), the credential gotchas (OpenAI's image API needs OPENAI_API_KEY, NOT Codex/ChatGPT OAuth), and the action=\"list\" recovery move. Use whenever asked to generate, draw, make, edit, or compose an image from a prompt."
metadata:
  {"openclaw": {"emoji": "🖼️", "always": true}}
tier: deferred
---

# Image Generation

Two ways to produce an image. The **`image_generate` tool is the reliable workhorse** — it works whenever any image provider is keyed, regardless of your chat model. Native model output is a fast-path that only works when your *current* model genuinely emits images.

## `image_generate` — the tool (default to this)

It's progressive-disclosure: `tools_load` it, then call it. Parameters:

- `prompt` (required) — what to generate.
- `model` — `provider/model` override, e.g. `google/gemini-3-pro-image-preview`, `openai/gpt-image-1`, `fal/fal-ai/flux/dev`.
- `size` — `1024x1024`, `1536x1024`, `1024x1536`, …
- `aspectRatio` — `16:9`, `9:16`, `3:2`, …
- `resolution` — `1K` / `2K` / `4K`.
- `count` — 1–4.
- `image` / `images` — reference image(s) for **edit** mode.
- `action: "list"` — inspect providers, each one's default model, the auth env var it needs, and its capabilities.

Generated images **auto-deliver** as workspace media paths (chat-attachments). You don't save or attach anything yourself.

When you tell the user what made the image, **name the model in plain language** — e.g. "Google's Gemini Flash image model", "FLUX.1 on fal", "OpenAI's gpt-image-1" — not the raw `provider/model` id like `google/gemini-3.1-flash-image-preview`.

## What image models can I use here?

**Default to `image_generate` with `action="list"`.** It returns **only the image
providers** present, each with its default model, the auth env var it needs, and
the generation controls you can pass (sizes, aspect ratios, resolutions, edit +
max refs). That's the basic, image-specific view and is usually all you need.

If you want richer catalogue detail — release date, cost tier, recommended pick,
descriptions — the `models` tool with `capabilities: ["image"]` lists the
image-capable models from the full catalogue. Reach for it only when
`action="list"` isn't enough.

## Picking a model, and changing the default

Don't go spelunking through config or memory to answer "which model / how do I
change it" — it's the points below.

- **For one image**, pass `model: "provider/model"` to `image_generate` (e.g.
  `google/gemini-3-pro-image-preview`). One-off, no config change.
- **The persistent default** is one config key:
  `agents.defaults.imageGenerationModel.primary`. The operator picks it in
  **Settings → Image Models**; point them there rather than hand-editing config.
  With nothing pinned, the tool auto-picks a connected provider each call (fine —
  that's normal).
- **A model/provider that isn't listed** needs its provider connected with an API
  key (`OPENAI_API_KEY` / `GEMINI_API_KEY` / `FAL_KEY`). You can't add credentials
  yourself — tell the operator which provider to connect (Settings → Providers or
  Image Models); it then appears in the list.

## A service we have no built-in for — adapter-bound, read this

Image generation is **adapter-bound**: it dispatches only to providers with a
registered adapter — **google, openai, fal, xai, openrouter**. So do NOT promise
to "connect" an arbitrary service for *images* the way you can for chat — most
custom connections are chat-only.

The ONE exception is a service that speaks the **OpenAI Images API**
(`POST /v1/images/generations`, `b64_json`). Connect it with the `providers` tool
(name + baseUrl + key).

**For a custom provider, START with `action="list"`.** Unlike the built-ins (whose
models are known), a custom connection's models are discovered LIVE — `action=
"list"` calls `GET {baseUrl}/models` and shows that connection's **image-capable
models**, so you pick a real id instead of guessing. Then generate with
`model: "<connection>/<model-id>"`. (If you generate with no `model`, the tool
discovers and returns the available image models — re-run with one.) The key is
read from the connection (vault) or a derived `<CONNECTION>_API_KEY` env var, so it
works even for a host we were never told the name of.

**Just connected it and `action="list"` doesn't show it yet?** That's expected, not
a broken connection. The agent's tools captured their config at the start of the
turn, so a just-added provider isn't visible until the model caches refresh: run
`oc_flush_model_caches` (or simply retry on the next turn) and it appears.

Its limits: OpenAI Images shape **only** — `size` works, `aspectRatio` /
`resolution` and editing do not. Services with bespoke APIs (Google's
`:generateContent`, fal's model-path API, OpenRouter's chat-modality images) are
**not** covered by the generic adapter — they need their own.

## The gotchas that actually bite — this is why the skill exists

- **Geometry differs by provider. Do not send `aspectRatio` to OpenAI.** OpenAI image gen takes `size` only and *rejects* `aspectRatio` ("openai generate does not support aspectRatio overrides"). Google and fal take `aspectRatio` + `resolution`. If you don't know the provider, run `action="list"` first, or use `size` for OpenAI and `aspectRatio` for Google/fal.
- **OpenAI image generation needs `OPENAI_API_KEY` — Codex / ChatGPT OAuth does NOT grant it.** On a box authenticated with OpenAI Codex OAuth, `openai/*` image gen fails ("No API key found for provider openai") *even though OpenAI chat works*. Never assume OpenAI images are available just because OpenAI chat is. Per-provider auth: OpenAI → `OPENAI_API_KEY`; Google → `GEMINI_API_KEY` / `GOOGLE_API_KEY`; fal → `FAL_KEY`.
- **`action="list"` is the discovery + recovery move.** It returns which providers are present, their default model, the env var each needs, and per-provider capabilities (sizes, aspect ratios, resolutions, edit + max reference images). Run it when unsure, and the moment a call fails.
- **Each built-in provider is marked `configured with key` or `needs key configuration` — only configured ones work.** A provider marked **configured with key** has an API key (env) or a connection in Settings → Providers and can generate now. One marked **needs key configuration** has neither, so pinning a `model:` from it WILL fail. The list leads with the configured providers: pin a `model:` only from those, or omit `model` to auto-pick a configured one. If none are configured, relay the exact key to set (the list shows it) or tell the user to connect the provider in Settings → Providers — never keep retrying a `needs key configuration` provider.
- **Never loop on a failing provider.** If one isn't keyed/configured, switch to one that *is* (from the list) or tell the user the exact key to set — don't retry the same call. If **no** provider is configured at all, the tool returns a clear "configure a provider" result: relay it to the user and stop calling.
- **A pinned `model` that fails is REPORTED, not silently swapped.** When you pass `model:` and it's unavailable, not keyed, or broken, the tool returns THAT model's error so you (and the user) know the chosen model didn't work — it does NOT quietly generate with the configured default instead (e.g. asking for `fal/...` with no `FAL_KEY` errors, rather than serving Google). Relay the error, or pick a different model explicitly. To opt into automatic fallback to the configured default on failure, pass `allowFallback: true`.
- **Edit mode** uses `image` / `images` reference inputs. Max references vary (fal allows 1; Google/OpenAI allow more — `action="list"` shows each provider's max). Resolution is inferred from the input image when you don't set it.

## Native model output (fast-path, only when your model truly emits images)

If your *current* chat model natively emits images — Gemini image models, or OpenAI image-capable models **only when `OPENAI_API_KEY` is set** — generate inline with no tool call; it's saved automatically. Claude and other text-only models do **not** emit images: use the tool. When unsure, use the tool — it always works when a provider is keyed.

Never substitute ASCII art, SVG, HTML/canvas, or code for a plain "draw X" request unless the user explicitly asked for that format.
