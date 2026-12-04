---
name: ui-images
description: "The Admin Image Models page: Generation (/admin/images), the ordered models that create new images, and Vision (/admin/images/vision), the ordered models that describe the images, videos and PDFs an agent is sent. Load when the operator asks which model makes or reads images, videos or PDFs, or wants to change their order."
tags: [routable, not-routable, used-automatically, only-when-you-pick-it, right-now, billing, order, failover, video, video-description, pdf, pdfs, pdf-reading, images, image-models, generation, create-images, image-understanding, image-description, vision, describe, default-model, picture, generate, imported, automatic, catalogue, models, per-provider, image-capable, tab]
parent: ui-admin
metadata:
  player-one:
    emoji: "\U0001F4F7"
disable-model-invocation: true
---

# Admin → Routing & Models → Other Uses: Images & Vision

Images and Vision live under **Admin → Routing & Models → Other Uses** on two sub-tabs: **Images** at `/admin/routing/other/images` and **Vision & PDFs** at `/admin/routing/other/vision` (the old `/admin/images` and `/admin/images/vision` routes redirect here). Both use the shared three-tier model list (**Right now**, **Used automatically**, **Only when you pick it**, collapsed **Switched off (N)**, drag/switch controls, **Allow** for **Needs your OK**, **Reset the order**, **Test**, and **Add an image provider**): the `ui-models` skill owns those list mechanics. Direct and `via CLIProxyAPI` accounts appear together under their real service in pool order. Talk to the operator about "which models create your images, and in what order", not config keys.

- **Images** (`/admin/routing/other/images`): the models `image_generate` creates images with, in one order whichever chat model is in use. ChatGPT sign-ins' image models (direct or `via CLIProxyAPI`) sit as ordinary rows beside other providers; an API key that a plan account also serves starts in **Only when you pick it**. A call that names its model (`model` in `image_generate`) gets that model and no other unless it allows a fallback; an ignored model is never used. Each row shows how it bills (a plan sign-in's model is in your plan; an API key's model bills per image).
- **Vision & PDFs** (`/admin/routing/other/vision`) has three lists down the page. **Images**: models that describe an image an agent is sent when its chat model cannot see images (a vision-capable chat model reads images itself), plus the `oc_image` tool's models; they run on chat accounts, so a subscription serves them. **Video**: models that describe a video an agent is sent. **PDFs**: models that read a PDF an agent is sent when its chat model cannot read it itself. When the installation's config lists command-line describers by hand (`tools.media.image`), the page says so: they run before the models in the list.

## Acting on this page

- **Generating images is the `image_generate` tool, not this page** -- the page only sets the default the tool falls back to. The `image-generation` skill covers the tool and the per-provider differences (OpenAI uses size; Google and fal use aspect ratio plus resolution); its `list` action shows the available image models and what each needs.
- **Describing an image** is the `oc_image` tool, or happens by itself when an image arrives for a chat model that cannot see it; the page only sets which model does it.
- **What can appear here** comes from the model catalogue; the `models` tool lists it. A provider can be picked once it is connected on the Accounts page.
- **Setting the order**: the operator moves rows on this page, or you set the first row with the `models` tool's `set` (setting `image-generation` or `image-description`, a `provider/model` from its `list` with that kind): the row goes first among those the kind uses automatically. As the main agent it applies at once; any other agent's set asks the operator on an approval card in its chat. An agent never moves a row up from below the line: only the operator does, on this page.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Accounts](/admin/accounts)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- Vision & PDFs (models that describe images, video and PDFs) -- `/admin/routing/other/vision` (Images generation is `/admin/routing/other/images`)
- Connect an image provider -- `/admin/accounts`
- Routing & Models (chat, rules, effort, profiles) -- `/admin/routing`
- Per-image cost and usage -- `/admin/usage`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Coverage

Partial: you generate and describe images and list and recommend image models with your tools; the defaults are the operator's pick on this page, or yours through the `models` tool with their approval unless you are the main agent.
