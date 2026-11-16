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

# Admin → Image Models

The page is **Image Models**. It has two tabs, each its own route: **Generation** at `/admin/images` (the page's bare route, so a link to the page opens it) and **Vision** at `/admin/images/vision`. Every list on them is the same list as Agent Models. **Right now** at its top names the model that would serve now and the one that takes over. **Used automatically** is the order a call picks in, first row first, and the next row serves when one cannot; **Only when you pick it**, below the line, is never picked by itself or as a failover, and a row there still works when a call names its model. The operator drags a row by its grip (or moves it with Alt and the arrow keys, or its menu; below the line there is no order, since nothing there is used by itself, so a row there has no Move earlier or later and only crosses the line), or moves it across the line from the row's options, the sliders button at its right as on Accounts (**Use automatically** below the line or **Stop using automatically** above it, and beside it **Turn off for making images**, or on Vision **Turn off for describing images**, **describing video** or **reading PDFs**): a drag changes only the order, and a move across the line is that one model's switch. A model that can add to a bill asks once before it is used automatically. **Turn off for <use>** takes a row off both lists for that use alone, with no question: it is then never used for it, by itself, when the operator picks it or when a call or an agent names it (a call that names it is refused, saying how to turn it back on), and its other uses are untouched. A toast says so, with **Undo**. The rows turned off sit in **Turned off (N)**, collapsed at the foot of the page, each with **Turn back on**, which puts it back where it was before it was turned off: the switch it had then, or none, so it follows its account again. Only the operator turns one back on; an agent can turn one off. Its account's Used for switch on Accounts is the other way to keep a whole account's rows below the line. **Reset the order** returns the catalogue's order (there is no Automatic card: the order is the automatic choice). A row shows its model, its account, the account kind (API, Subscription or Included) and how it bills (In your plan, Included, Free, Pay per use, or Plan, can cost extra). A provider that was never connected has no row: when any were left out, **Add an image provider** under the list opens the Add an account dialog on its Images group and offers it instead. A row whose account cannot serve (signed out, switched off) stays in its list, greyed with the reason and **Open Accounts**; a row below the line because its account is off for this use says so, with **Change it on Accounts**; an ignored model says it is ignored. On every list of both tabs, a row that runs on an account has **Test** beside its options, the same test as Test on the Accounts page, on the account that would serve, with its answer under the row's name: which test ran, what it found and the time, or why it failed in the provider's own words. It never makes a real image or a real voice: a provider with a cheap check of its own runs that (for fal, a billing check), a provider with chat models a one-line chat with its cheapest model, and a provider with neither only checks that its address answers, which the line says. A row that runs on no account, or whose account cannot serve, has no Test. Talk to the operator about "which models create your images, and in what order", not config keys.

- **Generation** (`/admin/images`): the models the image-generation tool creates images with, in one order whichever chat model is in use. The ChatGPT sign-in's image model is a row like the others, and an API key that a plan account also serves starts in the lower list. A call that names its model (`model` in `image_generate`) gets that model and no other, unless it allows a fallback; a model the operator ignored is never used.
- **Vision** (`/admin/images/vision`) has three lists down the page, each with its heading. **Images**: the models that describe an image an agent is sent when its chat model cannot see images (a chat model that sees images reads them itself), and the models the `oc_image` tool uses; they run on chat's own accounts, so a subscription serves them. **Video**: the models that describe a video an agent is sent. **PDFs**: the models that read a PDF an agent is sent, when its chat model cannot read the file itself; the list shows once the runtime answers reading PDFs as a kind of its own. When the installation's config lists command-line describers by hand (tools.media.image), the page says so: they run before the models in the list.

## Acting on this page

- **Generating images is the `image_generate` tool, not this page** -- the page only sets the default the tool falls back to. The `image-generation` skill covers the tool and the per-provider differences (OpenAI uses size; Google and fal use aspect ratio plus resolution); its `list` action shows the available image models and what each needs.
- **Describing an image** is the `oc_image` tool, or happens by itself when an image arrives for a chat model that cannot see it; the page only sets which model does it.
- **What can appear here** comes from the model catalogue; the `models` tool lists it. A provider can be picked once it is connected on the Accounts page.
- **Setting the order**: the operator moves rows on this page, or you set the first row with the `models` tool's `set` (setting `image-generation` or `image-description`, a `provider/model` from its `list` with that kind): the row goes first among those the kind uses automatically. As the main agent it applies at once; any other agent's set asks the operator on an approval card in its chat. An agent never moves a row up from below the line: only the operator does, on this page.

## Related places

Common destinations from here, with the routes to build links from -- the route is the link target, shown to the operator only as a readable label (`[Accounts](/admin/accounts)`, never the bare path). Or use the `page.navigate` panel command when they ask to be taken there:

- The models that describe images, video and PDFs, when that is what the operator means -- `/admin/images/vision` (the Vision tab; `/admin/images` opens Generation)
- Connect an image provider -- `/admin/accounts`
- Agent Models (chat, jobs, flows) -- `/admin/models`
- Per-image cost and usage -- `/admin/usage`

The `web-ui-pages` skill is the authority for any route not listed here -- never guess one.

## Coverage

Partial: you generate and describe images and list and recommend image models with your tools; the defaults are the operator's pick on this page, or yours through the `models` tool with their approval unless you are the main agent.
