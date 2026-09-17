---
name: ui-images
description: "The Admin Image Models page (/admin/images): choose the default model the image-generation tool uses. Load when the operator asks which model makes images or wants to change it; generating is the image_generate tool and the image-generation skill."
tags: [images, image-models, image-generation, default-model, picture, generate, catalogue, models, per-provider, image-capable, tab]
parent: ui-admin
metadata:
  easy:
    emoji: "\U0001F4F7"
disable-model-invocation: true
---

# Admin → Images (the "Image Models" tab)

The tab bar labels this **Image Models**; its route is `/admin/images`. It picks the **default model the image-generation tool uses** when it is not told which one to use. Talk to the operator about "which model draws your images", not config keys.

The list shows only image-capable models from providers the operator has connected, grouped by family, plus an **Automatic** option (let the tool pick a connected image provider). A model from a non-curated or custom provider shows as "imported" -- pick that only if it actually generates images. Image generation is billed per image and always runs on a connected provider's credentials.

## Acting on this tab

- **Generating images is the `image_generate` tool, not this page** -- the page only sets the default the tool falls back to. The `image-generation` skill covers the tool and the per-provider differences (OpenAI uses size; Google and fal use aspect ratio plus resolution); its `list` action shows the available image models and what each needs.
- **What can appear here** comes from the curated catalogue's image capability; the `models` tool lists the catalogue. A provider only lights up once it is connected on the Providers tab.
- **Setting the default** is the operator's pick on this page -- it is a single config setting. You can recommend a model and explain the trade-off, and change it through config if asked (the `config-safety` skill governs that write), but the picker is the simplest path. The "Automatic" option lets the tool choose.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Providers](/admin/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Connect an image provider -- `/admin/providers`
- Agent Models (chat, jobs, flows) -- `/admin/models`
- Per-image cost and usage -- `/admin/usage`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Coverage

Partial: you generate images and list and recommend image models with your tools; choosing the default on this tab is the operator's pick (a single config setting).
