---
name: refero-styles
tags: [design, style, styles, refero, fonts, colors, colours, palette, theme, gallery, thumbnails, brand, vibe, screenshot]
description: "Browse, preview or apply a design style from refero.design: show the user a gallery of style screenshots, each linking to its refero page, or take a named style or URL and wire its fonts, colours, DESIGN.md, prompt and hero screenshot into the project under .refero/<brand>/. Triggers: show me some styles, design like X, use the Y style, match this vibe, grab fonts or colours from refero, a pasted styles.refero.design URL."
metadata:
  source: https://styles.refero.design
  argument-hint: <refero-style-url | brand-name | "browse">
  player-one:
    summary: "Browsing a gallery of design styles on refero.design, or applying a named style or styles.refero.design URL (fonts, colours, DESIGN.md, prompt) into the project. For 'design like X' style requests; other website inspiration sources are `webdesign-source-browser`."
---

# Refero Styles

Refero (https://styles.refero.design) is a curated library of brand design styles. Each style page lists fonts, colour palette, spacing, components, a copy-paste prompt, and a downloadable `DESIGN.md` aimed at AI agents. This skill has two modes:

- **Browse** — fetch the gallery and show the user a series of thumbnails so they can pick one.
- **Apply** — given a specific style URL or brand name, write its artefacts into the project.

## When to use which mode

Browse — when the user wants to see options:
- "show me some refero styles"
- "what styles are available?"
- "give me a few design options"
- "show me some clean / playful / dark styles" (filter the gallery by feel)

Apply — when the user has a specific brand in mind:
- "make this look like Linear / Stripe / Anthropic"
- "use the <brand> style from refero"
- user pastes a `https://styles.refero.design/style/<uuid>` URL

For *compliance* review against rules (accessibility, UX best practice), use `web-design-guidelines` instead.

## Browse mode — show a gallery

### Step 1: fetch the gallery

The `web_fetch` tool's default readability extractor strips the gallery cards — it returns ~1KB of landing copy and **no style entries**. Don't waste a turn on it.

Fetch the raw HTML and extract cards per-anchor (one block at a time). Do **not** run two parallel regexes for URLs and images and zip them — the page has 24+ `<link rel="preload" as="image">` tags in `<head>` and the orderings don't line up. You will mis-pair.

Use this exact recipe (urllib only — the workspace has **no `requests` module**):

```python
from urllib.request import urlopen, Request
import re, html, json

raw = urlopen(
    Request("https://styles.refero.design/", headers={"User-Agent": "Mozilla/5.0"}),
    timeout=20,
).read().decode("utf-8", "replace")

# Each card is wrapped in a single <a href="/style/UUID">...</a>.
# Extract per-anchor so name, image, and URL stay paired.
card_re = re.compile(r'<a[^>]+href="(/style/[0-9a-f-]{36})"[^>]*>(.*?)</a>', re.S)
img_re  = re.compile(r'<img[^>]+src="(https://images\.refero\.design[^"]+)"')
h3_re   = re.compile(r'<h3[^>]*>([^<]+)</h3>')
p_re    = re.compile(r'<p[^>]*>([^<]+)</p>')

cards = []
for path, inner in card_re.findall(raw):
    img  = img_re.search(inner)
    name = h3_re.search(inner)
    desc = p_re.search(inner)
    if not (img and name):
        continue
    cards.append({
        "url":   "https://styles.refero.design" + path,
        "name":  html.unescape(name.group(1)).strip(),
        "image": img.group(1),
        "desc":  html.unescape(desc.group(1)).strip() if desc else "",
    })
print(json.dumps(cards[:6], indent=2))
```

Refero's search box is client-side JS — `?q=` won't filter, so the homepage is the only entry point. Filter by vibe yourself, in Python or in your head, against the list you just extracted.

### Step 2: emit a stacked gallery using `<figure>`

The chat allows raw HTML through `rehype-raw`, and the sanitiser permits `<figure>` and `<figcaption>`. The chat's `prose figure` CSS styles every figure-with-caption the same way: rounded preview image and muted caption directly beneath, so image and caption read as one block.

**Strict per-style format — one `<figure>` per style:**

```html
<figure>
  <a href="<STYLE-URL>"><img src="<IMG>" alt="<NAME>" /></a>
  <figcaption><strong><NAME></strong> — <DESC><br/><a href="<STYLE-URL>"><STYLE-URL></a></figcaption>
</figure>
```

Filled example, two styles back-to-back:

```html
<figure>
  <a href="https://styles.refero.design/style/1f204e95-454a-437e-845b-c1b169d35607"><img src="https://images.refero.design/styles/refero.design/image/9c80a921-f401-4166-8b60-c025e1cd2e54.jpg" alt="ORYZO AI" /></a>
  <figcaption><strong>ORYZO AI</strong> — Cork-textured midnight laboratory<br/><a href="https://styles.refero.design/style/1f204e95-454a-437e-845b-c1b169d35607">https://styles.refero.design/style/1f204e95-454a-437e-845b-c1b169d35607</a></figcaption>
</figure>

<figure>
  <a href="https://styles.refero.design/style/fbcf9cbb-7c6b-449d-862a-bce521a8ab1d"><img src="https://images.refero.design/styles/refero.design/image/600da8c3-ca9a-4b5a-ae2c-b80c434b46fd.jpg" alt="Dimension" /></a>
  <figcaption><strong>Dimension</strong> — Deep-space command center<br/><a href="https://styles.refero.design/style/fbcf9cbb-7c6b-449d-862a-bce521a8ab1d">https://styles.refero.design/style/fbcf9cbb-7c6b-449d-862a-bce521a8ab1d</a></figcaption>
</figure>
```

Rules:
- **One `<figure>` per style.** No class needed — `prose figure` styles every figure-with-caption the same way.
- **`alt` on the image is required** (sanitiser keeps it, screen readers use it).
- **Caption is one `<figcaption>` with `<strong>name</strong>`, em-dash, blurb, `<br/>`, then the link.** Bold name gives the user a stable handle ("apply ORYZO"). The visible URL is also the `href`.
- **Blank line between figures** is fine but not required — the CSS gives each card its own vertical margin.
- **Default to 6 styles.** Variety, not a wall.
- If the user asked for a vibe ("clean", "playful", "dark", "editorial"), filter by brand association from the extracted list. If you don't know which match, say so and show a mixed selection.
- **Name each style by its refero name and caption.** A mood label of your own ("warm editorial") travels further than the picture and gets built from in its place.

Close with a one-liner: "Pick one and I'll wire it into the project — paste the URL or just say the name."

### Step 3: optional second pass

If the user replies with a brand name or URL, switch to Apply mode. Their latest pick is the reference: when they change their mind, the new style's screenshot and page URLs replace the old ones.

## Apply mode — wire a style into the project

### Inputs

Accept either:

1. A direct style URL — **must start with `https://styles.refero.design/`**, expected pattern `https://styles.refero.design/style/<uuid>`. Reject any other host (including bare `refero.design`, `www.refero.design`, or any subdomain other than `styles.`) and ask the user to supply a `styles.refero.design` URL.
2. A brand name. Resolve it by checking the gallery list you already fetched (or fetch it now). If you can't confidently identify a `https://styles.refero.design/style/<uuid>` URL, ask the user to paste it rather than guessing.

### Workflow

1. **Fetch the style page** with WebFetch. Ask it to extract:
   - Brand / style name
   - Font families with intended use (UI / display / mono) and the fallback fonts refero lists (Inter, DM Sans, Playfair, JetBrains Mono, etc.)
   - Full colour palette as `name: #hex` pairs
   - The DESIGN.md content (embedded inline on the page under "Copy .md")
   - The prompt blurb (the short evocative description)
   - The hero screenshot URL — refero serves this from `images.refero.design` (older entries may use a `*.public.blob.vercel-storage.com` URL; either works)

2. **Write artefacts into the project** under `.refero/<brand-slug>/`:
   - `DESIGN.md` — verbatim the file refero provides
   - `tokens.css` — the palette as CSS custom properties + a `font-family` stack per role, each opening with the public face refero recommends for that role
   - `prompt.txt` — the short prompt blurb (useful for downstream image / mock generation)
   - `source.txt` — the refero URL and screenshot URL on separate lines, so the user can re-open them

   Create the `.refero/` directory if it doesn't exist. Pick a slug from the brand name (lowercase, hyphenated).

3. **Look at the screenshot** with the `image` tool before you describe the style or build from it. The name, caption, prompt blurb, DESIGN.md and tokens describe the brand in words and values; the screenshot shows the composition, hierarchy and imagery being matched, and wins when they disagree. Building or restyling a site from the style is `website-builder`'s "Building from a selected reference": hand it both URLs.

4. **Surface to the user**:
   - The brand name and the path to the new `.refero/<brand>/` folder
   - The hero screenshot inline as a markdown image, linked to the refero page:
     ```markdown
     [![<Brand> — refero](https://images.refero.design/.../<id>.jpg)](https://styles.refero.design/style/<uuid>)
     ```
   - A one-line caveat about brand fonts: proprietary fonts (e.g. "Anthropic Sans") aren't downloadable from refero — `tokens.css` notes the proprietary name in a comment and stands in the public face refero recommends for that role, whichever it is: the style guide's choice outranks `frontend-design`'s font list. Only a role refero names no face for takes one you choose under that rule.

## tokens.css template

```css
:root {
  /* Colors — from refero.design/style/<uuid> */
  --color-<token>: #<hex>;
  /* ... */

  /* Typography — proprietary names noted in comments; each stack opens with the
     public face refero recommends for the role */
  --font-sans: "<refero's sans>", sans-serif; /* brand: Anthropic Sans */
  --font-serif: "<refero's serif>", Georgia, serif; /* brand: Anthropic Serif */
  --font-mono: "<refero's mono>", ui-monospace, monospace; /* brand: Anthropic Mono */
}
```

## Output to user (apply mode)

Keep it short. Image first so the user immediately sees what they got:

```
[![Anthropic — refero](<hero-url>)](https://styles.refero.design/style/<uuid>)

Saved Anthropic style to .refero/anthropic/
  - DESIGN.md
  - tokens.css  (16 colors, 3 font stacks)
  - prompt.txt
  - source.txt

Note: brand fonts (Anthropic Sans/Serif/Mono) are proprietary; tokens.css stands in the public faces refero recommends.
```

## Paid upgrade — Refero MCP

Refero sells an official MCP server ("Refero MCP") that exposes styles to agents directly without scraping. If the user wants richer integration (real-time search, more reliable extraction, programmatic style picking), point them at https://refero.design and tell them an MCP option exists for paid tiers — but do not attempt to install it unless they explicitly ask. This skill targets the free, public web version.
