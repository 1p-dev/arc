---
name: ui-images
description: "The Admin Image Models page: Generation (/admin/images), the model that creates new images, and Vision (/admin/images/vision), the model that describes images an agent is sent. Load when the operator asks which model makes or reads images, or wants to change it."
tags: [images, image-models, generation, create-images, image-understanding, image-description, vision, describe, default-model, picture, generate, imported, automatic, catalogue, models, per-provider, image-capable, tab]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F4F7"
disable-model-invocation: true
---

# Admin → Image Models

The page is **Image Models**. It has two tabs, each its own route: **Generation** at `/admin/images` (the page's bare route, so a link to the page opens it) and **Vision** at `/admin/images/vision`. Each tab holds one list, with an **Automatic** option, a group per provider labelled with its account kind (API, Subscription or Included), the catalogue's **Default** marked in each group, and a check on the current choice. A provider the operator has not connected is greyed out with "Not connected" and a link to Providers, and cannot be picked. Talk to the operator about "which model creates your images" and "which model describes the images your agents are sent", not config keys.

- **Generation** (`/admin/images`), which model creates your images: the default the image-generation tool uses when it is not told which one to use. It lists the catalogue's image-generation models, plus every model of a connected non-curated or custom provider, each carrying the caution "Imported / uncurated. Pick this only if it generates images." Image generation is billed per image and always runs on a connected provider's credentials.
- **Vision** (`/admin/images/vision`), which model describes the images your agents are sent (the setting is also called image understanding): the model that describes an image an agent is sent when the agent's chat model cannot see images (a chat model that sees images reads them itself), and the model the `oc_image` tool uses. It lists the chat models that take images, from providers Player One can describe images with. Automatic uses the chat model's own provider when it can describe images, else the first connected provider that can. When the installation's config lists its own image models (a hand-made list), the page says so: those describe images sent in chat first, and the choice here still sets the image tool's model. A saved model the provider no longer offers is named, with a prompt to pick another.

## Acting on this page

- **Generating images is the `image_generate` tool, not this page** -- the page only sets the default the tool falls back to. The `image-generation` skill covers the tool and the per-provider differences (OpenAI uses size; Google and fal use aspect ratio plus resolution); its `list` action shows the available image models and what each needs.
- **Describing an image** is the `oc_image` tool, or happens by itself when an image arrives for a chat model that cannot see it; the page only sets which model does it.
- **What can appear here** comes from the model catalogue; the `models` tool lists it. A provider can be picked once it is connected on the Providers page.
- **Setting the defaults**: the operator picks on this page, or you set either with the `models` tool's `set` (setting `image-generation` or `image-description`, a `provider/model` from its `list` with that kind). As the main agent it applies at once; any other agent's set asks the operator on an approval card in its chat. Automatic is the page's alone, and a Vision pick replaces only the primary model, so fallbacks set by hand stay.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Providers](/admin/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- The model that describes images, when that is the one the operator means -- `/admin/images/vision` (the Vision tab; `/admin/images` opens Generation)
- Connect an image provider -- `/admin/providers`
- Agent Models (chat, jobs, flows) -- `/admin/models`
- Per-image cost and usage -- `/admin/usage`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Coverage

Partial: you generate and describe images and list and recommend image models with your tools; the defaults are the operator's pick on this page, or yours through the `models` tool with their approval unless you are the main agent.
