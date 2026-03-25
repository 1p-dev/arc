---
name: image-generation
description: "Guidelines for generating images: when to use native model output vs the image_generate tool. Covers GPT-4o, Gemini, GPT-5/OpenAI routing, and tool-based generation."
metadata:
  {"openclaw": {"emoji": "🖼️", "always": true}}
tier: deferred
---

# Image Generation

You have two ways to generate images. Choose the right one for the request.

## Path 1 -- Native model output (preferred when available)

If your current model supports native image generation, simply generate the image as part of your response. The image will be saved to the workspace automatically.

**Models with native image output:**
- OpenAI: `gpt-4o`, `gpt-4o-mini`, GPT-5 / Codex / Responses-path image-capable models
- Google: `gemini-3.1-flash-image-preview`, `gemini-3-pro-image-preview`

**Important runtime rule:**
- In this stack, OpenAI GPT-5 / Codex / Responses-path models now support native image output end-to-end.
- That means plain requests like "draw a dog" should use the model's native image generation path when the current OpenAI model supports it.
- Do **not** substitute with ASCII art, HTML/canvas, SVG, or code-art unless the user explicitly asked for those formats.

When using native output:
- Describe what you want to generate in natural language
- The model produces the image inline in the response
- No tool call needed -- the image appears directly in the conversation
- The image is automatically saved to the workspace media directory

**Use native output when:**
- The user asks you to "draw", "create", "make", or "show me" an image
- The request is conversational and does not need fine-grained control
- You want the fastest, most natural generation flow

## Path 2 -- `image_generate` tool

Use the `image_generate` tool when you need capabilities that native output does not provide.

**Use `image_generate` when:**
- You need a **specific provider** (e.g. `openai/gpt-image-1.5`, `google/gemini-3-pro-image-preview`, `fal/*`)
- You need **size control** (`1024x1024`, `1536x1024`, `1024x1536`, etc.)
- You need **aspect ratio control** (`16:9`, `9:16`, `3:2`, etc.)
- You need **resolution control** (`1K`, `2K`, `4K`)
- You need **image editing** with reference images (upload an existing image and modify it)
- You need **multiple images** in one call (`count: 2-4`)
- Your current model does **not** support native image output (Claude, etc.)
- You want deterministic use of a specific image backend regardless of the current chat model

**Tool parameters:**
- `prompt` (required) -- what to generate
- `model` -- provider/model override, e.g. `openai/gpt-image-1.5`
- `size` -- pixel dimensions like `1024x1024`
- `aspectRatio` -- ratio like `16:9`
- `resolution` -- `1K`, `2K`, or `4K`
- `count` -- number of images (1-4)
- `image` / `images` -- reference image(s) for edit mode
- `action: "list"` -- inspect available providers and capabilities

## Decision summary

| Situation | Method |
|---|---|
| Casual "draw me a cat" and model is GPT-4o/Gemini | Native output |
| Need specific size/aspect ratio/resolution | `image_generate` tool |
| Need to edit an existing image | `image_generate` tool |
| Need a specific provider (fal, OpenAI image API) | `image_generate` tool |
| Model is GPT-5 / OpenAI Codex / OpenAI Responses path and supports native images | Native output |
| Current model is Claude or non-image model | `image_generate` tool |
| Want multiple images at once | `image_generate` tool |

## Notes

- All generated images (native or tool-based) are saved to the workspace.
- Native images from GPT-4o arrive as URLs that expire. They are downloaded and saved automatically.
- When using `image_generate`, the tool saves images and returns their workspace paths.
- For plain requests like "draw a dog", do not substitute with ASCII art, HTML/canvas artifacts, SVG, or code unless the user explicitly asks for those formats.
- For OpenAI GPT-5 / Codex image requests, prefer native output for plain conversational image generation. Use `image_generate` with `model: "openai/gpt-image-1"` when the user needs explicit image-tool controls.
- If you are unsure whether your model supports native output, use `image_generate` -- it always works when a provider is configured.
