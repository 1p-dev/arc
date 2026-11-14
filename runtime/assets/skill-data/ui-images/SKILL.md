---
name: ui-images
description: "The Admin Image Models page: Generation (/admin/images), the ordered models that create new images, and Vision (/admin/images/vision), the ordered models that describe the images and videos an agent is sent. Load when the operator asks which model makes or reads images or videos, or wants to change their order."
tags: [routable, not-routable, order, failover, video, video-description, images, image-models, generation, create-images, image-understanding, image-description, vision, describe, default-model, picture, generate, imported, automatic, catalogue, models, per-provider, image-capable, tab]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F4F7"
disable-model-invocation: true
---

# Admin → Image Models

The page is **Image Models**. It has two tabs, each its own route: **Generation** at `/admin/images` (the page's bare route, so a link to the page opens it) and **Vision** at `/admin/images/vision`. Every list on them is **two lists**: the **Routable** list on top is the order a call picks in, first row first, and the next row serves when one cannot; the **Not routable** list below is never picked by itself or as a failover, and a row there still works when a call names its model. The operator drags a row, or uses its arrows or its move button, to place it, and **Reset to the default order** returns the catalogue's order (there is no Automatic card: the order is the automatic choice). A row shows its model, its provider and the account kind (API, Subscription or Included). A row whose provider is not connected, is switched off, or whose model is ignored stays in its list, greyed out with the reason and a link to Providers. Talk to the operator about "which models create your images, and in what order", not config keys.

- **Generation** (`/admin/images`): the models the image-generation tool creates images with, in one order whichever chat model is in use. The ChatGPT sign-in's image model is a row like the others, and an API key that a plan account also serves starts in the lower list. A call that names its model (`model` in `image_generate`) gets that model and no other, unless it allows a fallback; a model the operator ignored is never used.
- **Vision** (`/admin/images/vision`) has two lists. **Images**: the models that describe an image an agent is sent when its chat model cannot see images (a chat model that sees images reads them itself), and the models the `oc_image` tool uses; they run on chat's own accounts, so a subscription serves them. **Video**: the models that describe a video an agent is sent, a list of its own. When the installation's config lists command-line describers by hand (tools.media.image), the page says so: they run before the models in the list.

## Acting on this page

- **Generating images is the `image_generate` tool, not this page** -- the page only sets the default the tool falls back to. The `image-generation` skill covers the tool and the per-provider differences (OpenAI uses size; Google and fal use aspect ratio plus resolution); its `list` action shows the available image models and what each needs.
- **Describing an image** is the `oc_image` tool, or happens by itself when an image arrives for a chat model that cannot see it; the page only sets which model does it.
- **What can appear here** comes from the model catalogue; the `models` tool lists it. A provider can be picked once it is connected on the Providers page.
- **Setting the order**: the operator moves rows on this page, or you set the first row with the `models` tool's `set` (setting `image-generation` or `image-description`, a `provider/model` from its `list` with that kind): the row goes first in the kind's routable list. As the main agent it applies at once; any other agent's set asks the operator on an approval card in its chat. An agent never moves a row out of the Not routable list: only the operator does, on this page.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Providers](/admin/providers)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- The model that describes images, when that is the one the operator means -- `/admin/images/vision` (the Vision tab; `/admin/images` opens Generation)
- Connect an image provider -- `/admin/providers`
- Agent Models (chat, jobs, flows) -- `/admin/models`
- Per-image cost and usage -- `/admin/usage`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Coverage

Partial: you generate and describe images and list and recommend image models with your tools; the defaults are the operator's pick on this page, or yours through the `models` tool with their approval unless you are the main agent.
